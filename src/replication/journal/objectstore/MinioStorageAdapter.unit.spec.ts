import { GetObjectCommand, PutObjectCommand, type S3 } from "@aws-sdk/client-s3";
import type { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { HttpResponse } from "@smithy/protocol-http";
import { reactiveSource } from "octagonal-wheels/dataobject/reactive";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { describe, expect, it, vi } from "vitest";

import type { BucketSyncSetting } from "@lib/common/types.ts";
import type { LiveSyncJournalReplicatorEnv } from "@lib/replication/journal/LiveSyncJournalReplicatorEnv.ts";
import { MinioStorageAdapter } from "./MinioStorageAdapter.ts";

type MockS3Client = {
    destroy?: ReturnType<typeof vi.fn>;
    listObjectsV2?: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
};

function createAdapter(client: MockS3Client) {
    const requestCount = reactiveSource(0);
    const responseCount = reactiveSource(0);
    const settings = {
        endpoint: "https://example.invalid",
        accessKey: "access-key",
        secretKey: "secret-key",
        bucket: "bucket",
        region: "us-east-1",
        bucketPrefix: "test/",
        forcePathStyle: true,
        useCustomRequestHandler: false,
        bucketCustomHeaders: "",
    } as BucketSyncSetting;
    const env = {
        services: {
            API: {
                getCustomFetchHandler: () => undefined,
                requestCount,
                responseCount,
            },
        },
    } as unknown as LiveSyncJournalReplicatorEnv;
    const adapter = new MinioStorageAdapter(settings, env);
    adapter._instance = client as unknown as S3;
    return { adapter, requestCount, responseCount };
}

describe("MinioStorageAdapter physical request activity", () => {
    it("bypasses a retained renderer response for an ignore-cache read after write", async () => {
        const encoder = new TextEncoder();
        let stored = encoder.encode("before");
        let retained: Uint8Array | undefined;
        const send = vi.fn(async (command: unknown) => {
            if (command instanceof PutObjectCommand) {
                stored = command.input.Body as Uint8Array;
                return {};
            }
            if (command instanceof GetObjectCommand) {
                // Model a renderer which may retain and reuse a `no-cache` response
                // after the object has been overwritten. `no-store` prevents that entry.
                const preventsStorage = command.input.ResponseCacheControl === "no-store";
                const response = preventsStorage || !retained ? stored : retained;
                if (!preventsStorage) retained = response;
                return {
                    Body: {
                        transformToByteArray: async () => response,
                    },
                };
            }
            throw new Error("Unexpected Object Storage command");
        });
        const { adapter } = createAdapter({ send });

        await expect(adapter.download("control.json", true)).resolves.toEqual(encoder.encode("before"));
        await expect(adapter.upload("control.json", encoder.encode("after"), "application/json")).resolves.toBe(true);

        await expect(adapter.download("control.json", true)).resolves.toEqual(encoder.encode("after"));
    });

    it("tracks an SDK command while it is in progress", async () => {
        const request = promiseWithResolvers<object>();
        const { adapter, requestCount, responseCount } = createAdapter({ send: vi.fn(() => request.promise) });

        const uploading = adapter.upload("file.txt", new TextEncoder().encode("content"), "text/plain");

        await vi.waitFor(() => expect(requestCount.value - responseCount.value).toBe(1));
        request.resolve({});
        await expect(uploading).resolves.toBe(true);
        expect(requestCount.value).toBe(1);
        expect(responseCount.value).toBe(1);
    });

    it("keeps a download active until its response body has been consumed", async () => {
        const body = promiseWithResolvers<Uint8Array>();
        const send = vi.fn(() =>
            Promise.resolve({
                Body: {
                    transformToByteArray: () => body.promise,
                },
            })
        );
        const { adapter, requestCount, responseCount } = createAdapter({ send });

        const downloading = adapter.download("file.txt");

        await vi.waitFor(() => expect(requestCount.value - responseCount.value).toBe(1));
        body.resolve(new Uint8Array([1, 2, 3]));
        await expect(downloading).resolves.toEqual(new Uint8Array([1, 2, 3]));
        expect(requestCount.value).toBe(1);
        expect(responseCount.value).toBe(1);
    });

    it("distinguishes a missing object from an unavailable object store", async () => {
        const missing = Object.assign(new Error("The specified key does not exist"), { name: "NoSuchKey" });
        const { adapter } = createAdapter({ send: vi.fn(() => Promise.reject(missing)) });

        await expect(adapter.downloadWithResult("missing.json")).resolves.toEqual({ status: "not-found" });
    });

    it("returns a non-empty ETag as the available object's revision", async () => {
        const responseBody = new TextEncoder().encode("control");
        const send = vi.fn(() =>
            Promise.resolve({
                ETag: '"object-revision"',
                Body: {
                    transformToByteArray: async () => responseBody,
                },
            })
        );
        const { adapter } = createAdapter({ send });

        await expect(adapter.downloadWithResult("control.json")).resolves.toEqual({
            status: "available",
            value: responseBody,
            revision: '"object-revision"',
        });
    });

    it("preserves the available result shape when the response has no ETag", async () => {
        const responseBody = new TextEncoder().encode("control");
        const send = vi.fn(() =>
            Promise.resolve({
                Body: {
                    transformToByteArray: async () => responseBody,
                },
            })
        );
        const { adapter } = createAdapter({ send });

        await expect(adapter.downloadWithResult("control.json")).resolves.toEqual({
            status: "available",
            value: responseBody,
        });
    });

    it("uploads with the bucket prefix and IfMatch revision", async () => {
        const body = new TextEncoder().encode('{"forgotten":true}');
        const send = vi.fn(() => Promise.resolve({}));
        const { adapter } = createAdapter({ send });

        await expect(
            adapter.uploadIfUnchanged("devices/node.json", body, "application/json", '"etag-1"')
        ).resolves.toBe("updated");

        expect(send).toHaveBeenCalledOnce();
        const command = send.mock.calls[0][0] as PutObjectCommand;
        expect(command).toBeInstanceOf(PutObjectCommand);
        expect(command.input).toMatchObject({
            Bucket: "bucket",
            Key: "test/devices/node.json",
            Body: body,
            ContentType: "application/json",
            IfMatch: '"etag-1"',
        });
    });

    it.each([409, 412])("reports HTTP %s from a conditional upload as a conflict", async (status) => {
        const conflict = Object.assign(new Error("conditional write rejected"), {
            $metadata: { httpStatusCode: status },
        });
        const send = vi.fn(() => Promise.reject(conflict));
        const { adapter } = createAdapter({ send });

        await expect(
            adapter.uploadIfUnchanged("node.json", new Uint8Array(), "application/json", '"etag-1"')
        ).resolves.toBe("conflict");
        expect(send).toHaveBeenCalledOnce();
    });

    it("propagates non-conflict errors from a conditional upload", async () => {
        const failure = new Error("network failed");
        const send = vi.fn(() => Promise.reject(failure));
        const { adapter } = createAdapter({ send });

        await expect(
            adapter.uploadIfUnchanged("node.json", new Uint8Array(), "application/json", '"etag-1"')
        ).rejects.toBe(failure);
        expect(send).toHaveBeenCalledOnce();
    });

    it("rejects an empty conditional revision before sending a request", async () => {
        const send = vi.fn(() => Promise.resolve({}));
        const { adapter } = createAdapter({ send });

        await expect(adapter.uploadIfUnchanged("node.json", new Uint8Array(), "application/json", " ")).rejects.toThrow(
            TypeError
        );
        expect(send).not.toHaveBeenCalled();
    });

    it("preserves an object-store failure in the detailed download result", async () => {
        const failure = new Error("network failed");
        const { adapter } = createAdapter({ send: vi.fn(() => Promise.reject(failure)) });

        await expect(adapter.downloadWithResult("settings.json")).resolves.toEqual({
            status: "unavailable",
            error: failure,
        });
    });

    it("balances activity when an SDK command rejects", async () => {
        const { adapter, requestCount, responseCount } = createAdapter({
            send: vi.fn(() => Promise.reject(new Error("network failed"))),
        });

        await expect(adapter.upload("file.txt", new Uint8Array(), "text/plain")).resolves.toBe(false);

        expect(requestCount.value).toBe(1);
        expect(responseCount.value).toBe(1);
    });

    it("tracks each supported Object Storage command unit", async () => {
        const send = vi.fn(() => Promise.resolve({}));
        const listObjectsV2 = vi.fn(() => Promise.resolve({ Contents: [] }));
        const { adapter, requestCount, responseCount } = createAdapter({ listObjectsV2, send });

        await expect(adapter.listFiles("")).resolves.toEqual([]);
        await expect(adapter.deleteFiles(["file.txt"])).resolves.toBe(true);
        await expect(adapter.isAvailable()).resolves.toBe(true);
        await expect(adapter.getUsage()).resolves.toEqual({ estimatedSize: 0 });

        expect(requestCount.value).toBe(4);
        expect(responseCount.value).toBe(4);
    });

    it("lists prefixed files across continuation pages, including empty pages", async () => {
        const responses = [
            {
                Contents: [{ Key: "test/first" }, { Key: "other/ignored" }],
                IsTruncated: true,
                NextContinuationToken: "page-2",
            },
            { Contents: [], IsTruncated: true, NextContinuationToken: "page-3" },
            {
                Contents: [{ Key: "test/metadata-only" }],
                IsTruncated: true,
                NextContinuationToken: "page-4",
            },
            { Contents: [{ Key: "test/last" }], IsTruncated: false },
        ];
        const listObjectsV2 = vi.fn(() => Promise.resolve(responses.shift() ?? {}));
        const { adapter, requestCount, responseCount } = createAdapter({ listObjectsV2, send: vi.fn() });
        const pages: string[][] = [];

        const iterator = adapter.listFilePages?.("resume-from");
        expect(iterator).toBeDefined();
        if (!iterator) return;
        for await (const page of iterator) pages.push(page);

        expect(pages).toEqual([["first"], [], ["metadata-only"], ["last"]]);
        expect(listObjectsV2.mock.calls).toEqual([
            [{ Bucket: "bucket", Prefix: "test/", StartAfter: "test/resume-from" }],
            [{ Bucket: "bucket", Prefix: "test/", ContinuationToken: "page-2" }],
            [{ Bucket: "bucket", Prefix: "test/", ContinuationToken: "page-3" }],
            [{ Bucket: "bucket", Prefix: "test/", ContinuationToken: "page-4" }],
        ]);
        expect(requestCount.value).toBe(4);
        expect(responseCount.value).toBe(4);
    });

    it("fails a truncated listing without a continuation token", async () => {
        const listObjectsV2 = vi.fn(() => Promise.resolve({ Contents: [{ Key: "test/first" }], IsTruncated: true }));
        const { adapter } = createAdapter({ listObjectsV2, send: vi.fn() });

        const iterator = adapter.listFilePages?.("");
        expect(iterator).toBeDefined();
        if (!iterator) return;
        const pages: string[][] = [];

        await expect(async () => {
            for await (const page of iterator) pages.push(page);
        }).rejects.toThrow(/truncated.*progress/i);

        expect(pages).toEqual([["first"]]);
        expect(listObjectsV2).toHaveBeenCalledOnce();
    });

    it("fails a truncated listing when a continuation token repeats", async () => {
        const listObjectsV2 = vi
            .fn()
            .mockResolvedValueOnce({
                Contents: [{ Key: "test/first" }],
                IsTruncated: true,
                NextContinuationToken: "page-2",
            })
            .mockResolvedValueOnce({ Contents: [], IsTruncated: true, NextContinuationToken: "page-2" });
        const { adapter } = createAdapter({ listObjectsV2, send: vi.fn() });

        const iterator = adapter.listFilePages?.("");
        expect(iterator).toBeDefined();
        if (!iterator) return;
        const pages: string[][] = [];

        await expect(async () => {
            for await (const page of iterator) pages.push(page);
        }).rejects.toThrow(/truncated.*progress/i);

        expect(pages).toEqual([["first"], []]);
        expect(listObjectsV2).toHaveBeenCalledTimes(2);
    });

    it("keeps listFiles limited to one request for one-key probes", async () => {
        const listObjectsV2 = vi.fn(() =>
            Promise.resolve({
                Contents: [{ Key: "test/first" }],
                IsTruncated: true,
                NextContinuationToken: "unused-next-page",
            })
        );
        const { adapter } = createAdapter({ listObjectsV2, send: vi.fn() });

        await expect(adapter.listFiles("resume-from", 1)).resolves.toEqual(["first"]);

        expect(listObjectsV2).toHaveBeenCalledOnce();
        expect(listObjectsV2).toHaveBeenCalledWith({
            Bucket: "bucket",
            Prefix: "test/",
            StartAfter: "test/resume-from",
            MaxKeys: 1,
        });
    });

    it("tracks the custom request-handler path once at the SDK command boundary", async () => {
        const request = promiseWithResolvers<{ response: HttpResponse }>();
        const handle = vi.fn(() => request.promise);
        const requestCount = reactiveSource(0);
        const responseCount = reactiveSource(0);
        const env = {
            services: {
                API: {
                    getCustomFetchHandler: () => ({ handle }) as unknown as FetchHttpHandler,
                    requestCount,
                    responseCount,
                },
            },
        } as unknown as LiveSyncJournalReplicatorEnv;
        const settings = {
            endpoint: "https://example.invalid",
            accessKey: "access-key",
            secretKey: "secret-key",
            bucket: "bucket",
            region: "us-east-1",
            bucketPrefix: "test/",
            forcePathStyle: true,
            useCustomRequestHandler: true,
            bucketCustomHeaders: "",
        } as BucketSyncSetting;
        const adapter = new MinioStorageAdapter(settings, env);

        const uploading = adapter.upload("file.txt", new TextEncoder().encode("content"), "text/plain");

        await vi.waitFor(() => {
            expect(requestCount.value - responseCount.value).toBe(1);
            expect(handle).toHaveBeenCalledOnce();
        });
        request.resolve({ response: new HttpResponse({ headers: {}, statusCode: 200 }) });
        await expect(uploading).resolves.toBe(true);
        expect(requestCount.value).toBe(1);
        expect(responseCount.value).toBe(1);
    });
});

describe("MinioStorageAdapter resource ownership", () => {
    it("destroys its SDK client exactly once when disposed repeatedly", async () => {
        const destroy = vi.fn();
        const { adapter } = createAdapter({ destroy, send: vi.fn() });

        await (adapter as any).dispose();
        await (adapter as any).dispose();

        expect(destroy).toHaveBeenCalledOnce();
        expect(adapter._instance).toBeUndefined();
    });

    it("destroys the former SDK client before applying new settings", () => {
        const destroy = vi.fn();
        const { adapter } = createAdapter({ destroy, send: vi.fn() });

        adapter.applyNewConfig({ ...adapter._settings, endpoint: "https://replacement.invalid" });

        expect(destroy).toHaveBeenCalledOnce();
        expect(adapter._instance).toBeUndefined();
        expect(adapter._settings.endpoint).toBe("https://replacement.invalid");
    });
});
