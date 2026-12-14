import {
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadBucketCommand,
    type ListObjectsV2CommandOutput,
    PutObjectCommand,
    S3,
    type ServiceInputTypes,
} from "@aws-sdk/client-s3";
import { applyMd5BodyChecksumMiddleware } from "@smithy/middleware-apply-body-checksum";
import { Md5 } from "@smithy/md5-js";
import { ConfiguredRetryStrategy } from "@smithy/util-retry";
import type { FinalizeHandlerArguments, SourceData } from "@smithy/types";
import { promiseWithResolvers } from "octagonal-wheels/promises";

import { LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE, type BucketSyncSetting } from "@lib/common/types.ts";
import { Logger } from "@lib/common/logger.ts";
import type { RemoteDBStatus } from "@lib/replication/LiveSyncAbstractReplicator.ts";
import {
    JournalStorageReadStatuses,
    type IJournalStorage,
    type JournalStorageConditionalWriteResult,
    type JournalStorageReadResult,
} from "./JournalStorageAdapter.ts";
import { parseHeaderValues } from "@lib/common/utils.ts";
import type { LiveSyncJournalReplicatorEnv } from "@lib/replication/journal/LiveSyncJournalReplicatorEnv.ts";
import { runWithTrackedPhysicalRequest } from "@lib/services/lib/remoteActivity.ts";

export class MinioStorageAdapter implements IJournalStorage {
    _instance?: S3;
    _settings: BucketSyncSetting;
    _env: LiveSyncJournalReplicatorEnv;

    constructor(settings: BucketSyncSetting, env: LiveSyncJournalReplicatorEnv) {
        this._settings = settings;
        this._env = env;
    }

    private async runTrackedRequest<T>(task: () => T | PromiseLike<T>): Promise<T> {
        return await runWithTrackedPhysicalRequest(this._env.services.API, task);
    }

    applyNewConfig(settings: BucketSyncSetting): void {
        this.dispose();
        this._settings = settings;
    }

    /** Release the SDK client owned by this adapter. Repeated calls are safe. */
    dispose(): void {
        const instance = this._instance;
        this._instance = undefined;
        instance?.destroy();
    }

    get customHeaders(): [string, string][] {
        return this._settings.bucketCustomHeaders.length == 0
            ? []
            : Object.entries(parseHeaderValues(this._settings.bucketCustomHeaders));
    }

    _getClient(): S3 {
        if (this._instance) return this._instance;

        const ep = this._settings.endpoint
            ? {
                  endpoint: this._settings.endpoint,
                  forcePathStyle: this._settings.forcePathStyle,
              }
            : {};

        this._instance = new S3({
            region: this._settings.region,
            ...ep,
            credentials: {
                accessKeyId: this._settings.accessKey,
                secretAccessKey: this._settings.secretKey,
            },
            maxAttempts: 4,
            retryStrategy: new ConfiguredRetryStrategy(4, (attempt: number) => 100 + attempt * 1000),
            requestHandler: this._settings.useCustomRequestHandler
                ? this._env.services.API.getCustomFetchHandler()
                : undefined,
            requestChecksumCalculation: "WHEN_REQUIRED",
            responseChecksumValidation: "WHEN_REQUIRED",
        });

        const bucketCustomHeaders = this.customHeaders;
        this._instance.middlewareStack.add(
            (next, context) => (args: FinalizeHandlerArguments<ServiceInputTypes>) => {
                bucketCustomHeaders.forEach(([key, value]) => {
                    if (key && value) {
                        (args.request as { headers: Record<string, string> }).headers[key] = value;
                    }
                });
                return next(args);
            },
            {
                name: "addBucketCustomHeadersMiddleware",
                step: "finalizeRequest",
                priority: "low",
            }
        );

        const arrayBufferToBase64Sync = (buffer: ArrayBufferLike) => {
            return btoa(String.fromCharCode(...new Uint8Array(buffer)));
        };

        this._instance.middlewareStack.add(
            applyMd5BodyChecksumMiddleware({
                md5: Md5,
                base64Encoder: (data: Uint8Array) => arrayBufferToBase64Sync(data.buffer),
                streamHasher: (hashConstructor, stream) => {
                    const result = promiseWithResolvers<Uint8Array>();
                    const hash = new hashConstructor();
                    stream.on("data", (chunk: SourceData) => {
                        hash.update(chunk);
                    });
                    stream.on("end", () => {
                        result.resolve(hash.digest());
                    });
                    return result.promise;
                },
            }),
            {
                step: "build",
                name: "applyMd5BodyChecksumMiddlewareForDeleteObjects",
            }
        );

        return this._instance;
    }

    async upload(key: string, data: Uint8Array, mime: string): Promise<boolean> {
        try {
            const client = this._getClient();
            const cmd = new PutObjectCommand({
                Bucket: this._settings.bucket,
                Key: `${this._settings.bucketPrefix}${key}`,
                Body: data,
                ContentType: mime,
            });
            if (await this.runTrackedRequest(() => client.send(cmd))) {
                return true;
            }
        } catch (ex) {
            Logger(`Could not upload ${key}`);
            Logger(ex, LOG_LEVEL_VERBOSE);
        }
        return false;
    }

    async uploadIfUnchanged(
        key: string,
        data: Uint8Array,
        mime: string,
        revision: string
    ): Promise<JournalStorageConditionalWriteResult> {
        if (revision.trim().length === 0) {
            throw new TypeError("A non-empty revision is required for a conditional upload");
        }
        const client = this._getClient();
        const cmd = new PutObjectCommand({
            Bucket: this._settings.bucket,
            Key: `${this._settings.bucketPrefix}${key}`,
            Body: data,
            ContentType: mime,
            IfMatch: revision,
        });
        try {
            await this.runTrackedRequest(() => client.send(cmd));
            return "updated";
        } catch (ex) {
            if (isConditionalWriteConflict(ex)) return "conflict";
            throw ex;
        }
    }

    async downloadWithResult(key: string, ignoreCache: boolean = false): Promise<JournalStorageReadResult<Uint8Array>> {
        const client = this._getClient();
        const cmd = new GetObjectCommand({
            Bucket: this._settings.bucket,
            Key: `${this._settings.bucketPrefix}${key}`,
            // The SDK serialises this response override as a signed query parameter.
            // Control-object reads use `no-store`: `no-cache` may retain the old
            // response and serve it after a successful PUT in the same renderer.
            ...(ignoreCache ? { ResponseCacheControl: "no-store" } : {}),
        });

        try {
            return await this.runTrackedRequest(async () => {
                const r = await client.send(cmd);
                if (r.Body) {
                    return {
                        status: JournalStorageReadStatuses.AVAILABLE,
                        value: new Uint8Array(await r.Body.transformToByteArray()),
                        ...(r.ETag?.trim() ? { revision: r.ETag } : {}),
                    };
                }
                return {
                    status: JournalStorageReadStatuses.UNAVAILABLE,
                    error: new Error(`The response body for ${key} was empty`),
                };
            });
        } catch (ex) {
            if (isMissingObjectError(ex)) {
                return { status: JournalStorageReadStatuses.NOT_FOUND };
            }
            Logger(`Could not download ${key}`);
            Logger(ex, LOG_LEVEL_VERBOSE);
            return {
                status: JournalStorageReadStatuses.UNAVAILABLE,
                error: ex,
            };
        }
    }

    async download(key: string, ignoreCache: boolean = false): Promise<Uint8Array | false> {
        const result = await this.downloadWithResult(key, ignoreCache);
        return result.status === JournalStorageReadStatuses.AVAILABLE ? result.value : false;
    }

    async listFiles(from: string, limit?: number): Promise<string[]> {
        const objects = await this.listObjectsPage(from, limit);
        return this.getFileKeys(objects);
    }

    async *listFilePages(from: string): AsyncIterable<string[]> {
        let continuationToken: string | undefined;
        const seenContinuationTokens = new Set<string>();

        while (true) {
            const objects = await this.listObjectsPage(from, undefined, continuationToken);
            yield this.getFileKeys(objects);

            if (!objects.IsTruncated) return;

            const nextContinuationToken = objects.NextContinuationToken;
            if (!nextContinuationToken || seenContinuationTokens.has(nextContinuationToken)) {
                throw new Error(
                    "Truncated Object Storage listing made no progress: the continuation token was missing or repeated"
                );
            }
            seenContinuationTokens.add(nextContinuationToken);
            continuationToken = nextContinuationToken;
        }
    }

    private async listObjectsPage(from: string, limit?: number, continuationToken?: string) {
        const client = this._getClient();
        return await this.runTrackedRequest(() =>
            client.listObjectsV2({
                Bucket: this._settings.bucket,
                Prefix: this._settings.bucketPrefix,
                ...(continuationToken === undefined
                    ? { StartAfter: `${this._settings.bucketPrefix || ""}${from || ""}` }
                    : { ContinuationToken: continuationToken }),
                ...(limit ? { MaxKeys: limit } : {}),
            })
        );
    }

    private getFileKeys(objects: ListObjectsV2CommandOutput): string[] {
        const prefix = this._settings.bucketPrefix;
        const keys: string[] = [];
        for (const object of objects.Contents ?? []) {
            const key = object.Key;
            if (key?.startsWith(prefix)) keys.push(key.substring(prefix.length));
        }
        return keys;
    }

    async deleteFiles(keys: string[]): Promise<boolean> {
        if (keys.length === 0) return true;
        const client = this._getClient();
        try {
            const cmd = new DeleteObjectsCommand({
                Bucket: this._settings.bucket,
                Delete: {
                    Objects: keys.map((e) => ({ Key: `${this._settings.bucketPrefix}${e}` })),
                },
            });
            const r = await this.runTrackedRequest(() => client.send(cmd));
            const { Deleted, Errors } = r;
            const deleteCount = Deleted?.length || 0;
            const errorCount = Errors?.length || 0;
            Logger(
                `${deleteCount} items deleted.${errorCount !== 0 ? ` (${errorCount} items failed to delete)` : ""}`,
                LOG_LEVEL_VERBOSE,
                "reset-bucket"
            );
            return errorCount === 0;
        } catch (ex) {
            Logger(`WARNING! Could not delete files.`, LOG_LEVEL_NOTICE, "reset-bucket");
            Logger(ex, LOG_LEVEL_VERBOSE);
            return false;
        }
    }

    async isAvailable(): Promise<boolean> {
        const client = this._getClient();
        const cmd = new HeadBucketCommand({ Bucket: this._settings.bucket });
        try {
            await this.runTrackedRequest(() => client.send(cmd));
            return true;
        } catch (ex) {
            Logger(`Could not connect to the remote bucket`, LOG_LEVEL_NOTICE);
            Logger(ex, LOG_LEVEL_VERBOSE);
            return false;
        }
    }

    async getUsage(): Promise<false | RemoteDBStatus> {
        const client = this._getClient();
        try {
            const objects = await this.runTrackedRequest(() => client.listObjectsV2({ Bucket: this._settings.bucket }));
            if (!objects.Contents) return {};
            return {
                estimatedSize: objects.Contents.reduce((acc, e) => acc + (e.Size || 0), 0),
            };
        } catch (ex) {
            Logger(`Could not get status of the remote bucket`, LOG_LEVEL_NOTICE);
            Logger(ex, LOG_LEVEL_VERBOSE);
            return false;
        }
    }
}

function isConditionalWriteConflict(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const { httpStatusCode } = (error as { $metadata?: { httpStatusCode?: number } }).$metadata ?? {};
    return httpStatusCode === 409 || httpStatusCode === 412;
}

function isMissingObjectError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const { name, Code, code } = error as { name?: string; Code?: string; code?: string };
    const errorCode = Code ?? code ?? name;
    return errorCode === "NoSuchKey" || errorCode === "NotFound";
}
