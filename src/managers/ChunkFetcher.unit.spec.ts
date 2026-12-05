import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import { defaultLogger, LOG_LEVEL_NOTICE, setGlobalLogFunction } from "@lib/common/logger.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ChunkFetcher, EVENT_CHUNK_FAILED, EVENT_MISSING_CHUNKS, EVENT_CHUNK_FETCHED, EVENT_MISSING_CHUNK_REMOTE } from "./ChunkFetcher";
import type { ChunkFetcherOptions } from "./ChunkFetcher";
import type { DocumentID, EntryLeaf } from "@lib/common/types";
import type { ChunkManager } from "./ChunkManager";
import type { IReplicatorService, ISettingService } from "@lib/services/base/IService";
import { ChunkDeliveryCoordinator } from "./ChunkDeliveryCoordinator";
import { delay, promiseWithResolvers } from "octagonal-wheels/promises";
import { collectingChunks } from "@lib/mock_and_interop/stores";

function createMockLeaf(id: string, data: string = `data-${id}`): EntryLeaf {
    return {
        _id: id as DocumentID,
        type: "leaf" as any,
        data: data,
    } as EntryLeaf;
}

describe("ChunkFetcher", () => {
    let chunkFetcher: ChunkFetcher;
    let mockChunkManager: Partial<ChunkManager>;
    let mockSettingService: Partial<ISettingService>;
    let mockReplicatorService: Partial<IReplicatorService> & { getActiveReplicator: ReturnType<typeof vi.fn> };
    let runBoundedRemoteActivity: ReturnType<typeof vi.fn>;
    let eventListeners: Map<string, ((...args: any[]) => void)[]>;
    let deliveryCoordinator: ChunkDeliveryCoordinator;
    let initialCollectingChunks: number;

    beforeEach(() => {
        initialCollectingChunks = collectingChunks.value;
        // Reset event listeners
        eventListeners = new Map();

        // Mock ChunkManager
        deliveryCoordinator = new ChunkDeliveryCoordinator();
        const databaseId = crypto.randomUUID();
        mockChunkManager = {
            database: { id: async () => databaseId },
            addListener: vi.fn((event: string, handler: (...args: any[]) => void, options?: any) => {
                if (!eventListeners.has(event)) {
                    eventListeners.set(event, []);
                }
                eventListeners.get(event)!.push(handler);
            }),
            emitEvent: vi.fn((event: string, ...args: any[]) => {
                const handlers = eventListeners.get(event);
                if (handlers) {
                    handlers.forEach((handler) => handler(...args));
                }
            }),
            write: vi.fn().mockResolvedValue({
                result: true,
                processed: { written: 1 },
            }),
            read: vi.fn(async (ids: DocumentID[]) => ids.map(() => false)),
            deliveryCoordinator,
        } as any;

        // Mock SettingService
        mockSettingService = {
            currentSettings: vi.fn(() => ({
                minimumIntervalOfReadChunksOnline: 100,
                concurrencyOfReadChunksOnline: 2,
            })),
        } as any;

        // Mock ReplicatorService
        runBoundedRemoteActivity = vi.fn(async (task: () => unknown) => await task());
        mockReplicatorService = {
            getActiveReplicator: vi.fn(),
            runBoundedRemoteActivity,
        } as any;

        const options: ChunkFetcherOptions = {
            settingService: mockSettingService as ISettingService,
            chunkManager: mockChunkManager as ChunkManager,
            replicatorService: mockReplicatorService as IReplicatorService,
        };

        chunkFetcher = new ChunkFetcher(options);
    });

    afterEach(() => {
        chunkFetcher.destroy();
        deliveryCoordinator.dispose();
        expect(collectingChunks.value).toBe(initialCollectingChunks);
        vi.clearAllMocks();
    });

    describe("pending Chunk count", () => {
        it("counts each accepted identifier once while queued and releases it on destruction", () => {
            chunkFetcher.currentProcessing = chunkFetcher.concurrency;

            chunkFetcher.onEvent(["chunk-1", "chunk-1", "chunk-2"] as DocumentID[]);
            expect(collectingChunks.value).toBe(initialCollectingChunks + 2);
            chunkFetcher.onEvent(["chunk-2", "chunk-3"] as DocumentID[]);
            expect(collectingChunks.value).toBe(initialCollectingChunks + 3);

            chunkFetcher.destroy();
            expect(collectingChunks.value).toBe(initialCollectingChunks);
            chunkFetcher.onEvent(["chunk-4"] as DocumentID[]);
            chunkFetcher.destroy();
            expect(collectingChunks.value).toBe(initialCollectingChunks);
        });

        it("preserves the pending count owned by another fetcher", () => {
            const otherCoordinator = new ChunkDeliveryCoordinator();
            const otherFetcher = new ChunkFetcher({
                ...chunkFetcher.options,
                chunkManager: { ...mockChunkManager, deliveryCoordinator: otherCoordinator } as ChunkManager,
            });
            try {
                chunkFetcher.currentProcessing = chunkFetcher.concurrency;
                otherFetcher.currentProcessing = otherFetcher.concurrency;
                chunkFetcher.onEvent(["chunk-1", "chunk-2"] as DocumentID[]);
                otherFetcher.onEvent(["chunk-3"] as DocumentID[]);
                expect(collectingChunks.value).toBe(initialCollectingChunks + 3);

                chunkFetcher.destroy();
                expect(collectingChunks.value).toBe(initialCollectingChunks + 1);
                otherFetcher.destroy();
                expect(collectingChunks.value).toBe(initialCollectingChunks);
            } finally {
                otherFetcher.destroy();
                otherCoordinator.dispose();
            }
        });
    });

    it("keeps request diagnostics within the logger selected by each fetcher owner", async () => {
        const firstLog = vi.fn();
        const secondLog = vi.fn();
        const globalLog = vi.fn();
        const firstOptions = { ...chunkFetcher.options, log: firstLog };
        chunkFetcher.destroy();
        chunkFetcher = new ChunkFetcher(firstOptions);
        const otherCoordinator = new ChunkDeliveryCoordinator();
        const otherOptions = {
            ...firstOptions,
            log: secondLog,
            chunkManager: { ...mockChunkManager, deliveryCoordinator: otherCoordinator } as ChunkManager,
        };
        const otherFetcher = new ChunkFetcher(otherOptions);
        setGlobalLogFunction(globalLog);
        try {
            chunkFetcher.queue = ["first-owner" as DocumentID];
            await chunkFetcher.requestMissingChunks();
            expect(firstLog).toHaveBeenCalledWith("No active replicator was found to request missing chunks.");
            expect(secondLog).not.toHaveBeenCalled();
            otherFetcher.queue = ["second-owner" as DocumentID];
            await otherFetcher.requestMissingChunks();
            expect(secondLog).toHaveBeenCalledWith("No active replicator was found to request missing chunks.");
            expect(firstLog).toHaveBeenCalledTimes(1);
            expect(secondLog).toHaveBeenCalledTimes(1);
            expect(globalLog).not.toHaveBeenCalled();
        } finally {
            otherFetcher.destroy();
            otherCoordinator.dispose();
            setGlobalLogFunction(defaultLogger);
        }
    });

    describe("Initialization", () => {
        it("should initialize successfully", () => {
            expect(chunkFetcher).toBeDefined();
            expect(chunkFetcher.options).toBeDefined();
            expect(chunkFetcher.queue).toEqual([]);
        });

        it("should register event listener for EVENT_MISSING_CHUNKS", () => {
            expect(mockChunkManager.addListener).toHaveBeenCalledWith(
                EVENT_MISSING_CHUNKS,
                expect.any(Function),
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            );
        });

        it("should return correct interval from settings", () => {
            expect(chunkFetcher.interval).toBe(100);
        });

        it("should return correct concurrency from settings", () => {
            expect(chunkFetcher.concurrency).toBe(2);
        });

        it("should return chunkManager from options", () => {
            expect(chunkFetcher.chunkManager).toBe(mockChunkManager);
        });
    });

    describe("Destroy", () => {
        it("should clear queue and abort on destroy", () => {
            chunkFetcher.queue = ["id1" as DocumentID, "id2" as DocumentID];
            const abortSpy = vi.spyOn(chunkFetcher.abort, "abort");

            chunkFetcher.destroy();

            expect(chunkFetcher.queue).toEqual([]);
            expect(abortSpy).toHaveBeenCalled();
        });

        it("should release queued delivery claims on destroy", () => {
            const id = "chunk-1" as DocumentID;
            chunkFetcher.currentProcessing = chunkFetcher.concurrency;
            chunkFetcher.onEvent([id]);
            expect(deliveryCoordinator.isActivityActiveFor(id)).toBe(true);

            chunkFetcher.destroy();

            expect(deliveryCoordinator.isActivityActiveFor(id)).toBe(false);
        });
    });

    describe("Event Handling", () => {
        it("should add IDs to queue when receiving EVENT_MISSING_CHUNKS", () => {
            const ids = ["chunk-1" as DocumentID, "chunk-2" as DocumentID];

            chunkFetcher.onEvent(ids);

            expect(chunkFetcher.queue).toEqual(ids);
        });

        it("should deduplicate IDs in queue", () => {
            const ids1 = ["chunk-1" as DocumentID, "chunk-2" as DocumentID];
            const ids2 = ["chunk-2" as DocumentID, "chunk-3" as DocumentID];

            chunkFetcher.onEvent(ids1);
            chunkFetcher.onEvent(ids2);

            expect(chunkFetcher.queue).toHaveLength(3);
            expect(chunkFetcher.queue).toContain("chunk-1" as DocumentID);
            expect(chunkFetcher.queue).toContain("chunk-2" as DocumentID);
            expect(chunkFetcher.queue).toContain("chunk-3" as DocumentID);
        });

        it("should trigger requestMissingChunks when canRequestMore returns true", async () => {
            vi.spyOn(chunkFetcher, "canRequestMore").mockReturnValue(true);
            const requestSpy = vi.spyOn(chunkFetcher, "requestMissingChunks").mockResolvedValue();

            chunkFetcher.onEvent(["chunk-1" as DocumentID]);

            // Wait for setTimeout to trigger
            await new Promise((resolve) => setTimeout(resolve, 10));

            expect(requestSpy).toHaveBeenCalled();
        });
    });

    describe("canRequestMore", () => {
        it("should return true when processing is below concurrency and queue has items", () => {
            chunkFetcher.currentProcessing = 1;
            chunkFetcher.queue = ["chunk-1" as DocumentID];

            expect(chunkFetcher.canRequestMore()).toBe(true);
        });

        it("should return false when processing equals concurrency", () => {
            chunkFetcher.currentProcessing = 2;
            chunkFetcher.queue = ["chunk-1" as DocumentID];

            expect(chunkFetcher.canRequestMore()).toBe(false);
        });

        it("should return false when queue is empty", () => {
            chunkFetcher.currentProcessing = 0;
            chunkFetcher.queue = [];

            expect(chunkFetcher.canRequestMore()).toBe(false);
        });
    });

    describe("requestMissingChunks", () => {
        it("should return early if canRequestMore returns false", async () => {
            chunkFetcher.currentProcessing = 2;
            chunkFetcher.queue = [];

            await chunkFetcher.requestMissingChunks();

            expect(mockReplicatorService.getActiveReplicator).not.toHaveBeenCalled();
        });

        it("should request chunks from active replicator", async () => {
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf("chunk-1")]),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = ["chunk-1" as DocumentID];

            await chunkFetcher.requestMissingChunks();

            expect(mockReplicatorService.getActiveReplicator).toHaveBeenCalled();
            expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledWith(["chunk-1"], false);
        });

        it("should run each remote chunk request through the bounded remote activity boundary", async () => {
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf("chunk-1")]),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);
            chunkFetcher.queue = ["chunk-1" as DocumentID];

            await chunkFetcher.requestMissingChunks();

            expect(runBoundedRemoteActivity).toHaveBeenCalledOnce();
            expect(runBoundedRemoteActivity).toHaveBeenCalledWith(expect.any(Function), {
                label: "chunk-fetch",
            });
        });

        it("should not start a remote chunk request before entering the activity boundary", async () => {
            const activityMayStart = promiseWithResolvers<void>();
            runBoundedRemoteActivity.mockImplementation(async (task: () => unknown) => {
                await activityMayStart.promise;
                return await task();
            });
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf("chunk-1")]),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.onEvent(["chunk-1" as DocumentID]);
            await delay(20);

            expect(mockReplicator.fetchRemoteChunks).not.toHaveBeenCalled();

            activityMayStart.resolve();
            await vi.waitFor(() => expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledOnce());
        });

        it("should release queued claims when the activity runner rejects before entry", async () => {
            const id = "chunk-1" as DocumentID;
            runBoundedRemoteActivity.mockRejectedValue(new Error("activity unavailable"));
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf(id)]),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.onEvent([id]);
            expect(collectingChunks.value).toBe(initialCollectingChunks + 1);
            await vi.waitFor(() => expect(deliveryCoordinator.isActivityActiveFor(id)).toBe(false));

            expect(collectingChunks.value).toBe(initialCollectingChunks);
            expect(chunkFetcher.queue).toEqual([]);
            expect(mockReplicator.fetchRemoteChunks).not.toHaveBeenCalled();
        });

        it("should release queued claims when the activity runner never enters", async () => {
            chunkFetcher.destroy();
            chunkFetcher = new ChunkFetcher({
                chunkManager: mockChunkManager as ChunkManager,
                deliveryStallTimeoutMs: 20,
                replicatorService: mockReplicatorService as IReplicatorService,
                settingService: mockSettingService as ISettingService,
            });
            const id = "chunk-1" as DocumentID;
            runBoundedRemoteActivity.mockImplementation(() => new Promise(() => undefined));
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf(id)]),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.onEvent([id]);
            expect(deliveryCoordinator.isActivityActiveFor(id)).toBe(true);
            expect(collectingChunks.value).toBe(initialCollectingChunks + 1);
            await delay(40);

            expect(collectingChunks.value).toBe(initialCollectingChunks);
            expect(deliveryCoordinator.isActivityActiveFor(id)).toBe(false);
            expect(chunkFetcher.queue).toEqual([]);
            expect(mockReplicator.fetchRemoteChunks).not.toHaveBeenCalled();
        });

        it("reports rejected plaintext without storing it and permits a later explicit request", async () => {
            const id = "h:+blocked" as DocumentID;
            const fetchRemoteChunks = vi.fn().mockRejectedValue({
                name: "UnencryptedContentRejectedError",
                code: "UNENCRYPTED_CONTENT_REJECTED",
                documentId: id,
                contentKind: "chunk",
                message: "Synthetic error text must not be logged wholesale",
            });
            mockReplicatorService.getActiveReplicator.mockReturnValue({ fetchRemoteChunks });
            const log = vi.fn();
            setGlobalLogFunction(log);
            try {
                chunkFetcher.queue = [id];
                await chunkFetcher.requestMissingChunks();
                expect(mockChunkManager.write).not.toHaveBeenCalled();
                expect(mockChunkManager.emitEvent).not.toHaveBeenCalledWith(EVENT_CHUNK_FETCHED, expect.anything());
                expect(collectingChunks.value).toBe(initialCollectingChunks);
                expect(
                    log.mock.calls.some(
                        ([message, level]) =>
                            level === LOG_LEVEL_NOTICE &&
                            typeof message === "string" &&
                            message.includes("Accept unencrypted content")
                    )
                ).toBe(true);
                expect(log.mock.calls.some(([message]) => typeof message === "object")).toBe(false);

                fetchRemoteChunks.mockResolvedValue([createMockLeaf(id)]);
                chunkFetcher.queue = [id];
                await chunkFetcher.requestMissingChunks();
                expect(mockChunkManager.write).toHaveBeenCalledOnce();
                expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(EVENT_CHUNK_FETCHED, createMockLeaf(id));
                expect(collectingChunks.value).toBe(initialCollectingChunks);
            } finally {
                setGlobalLogFunction(defaultLogger);
            }
        });

        it("logs invalid Chunk identifiers without bodies and allows a later valid response", async () => {
            const id = "h:invalid-response" as DocumentID;
            const body = "Synthetic rejected body must not appear in logs";
            const fetchRemoteChunks = vi
                .fn()
                .mockResolvedValue([{ _id: id, type: "leaf", data: { body } }, { data: { body } }]);
            mockReplicatorService.getActiveReplicator.mockReturnValue({ fetchRemoteChunks });
            const log = vi.fn();
            setGlobalLogFunction(log);
            try {
                chunkFetcher.queue = [id];
                await chunkFetcher.requestMissingChunks();
                expect(mockChunkManager.write).not.toHaveBeenCalled();
                expect(mockChunkManager.emitEvent).not.toHaveBeenCalledWith(EVENT_CHUNK_FETCHED, expect.anything());
                expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(EVENT_MISSING_CHUNK_REMOTE, id);
                expect(collectingChunks.value).toBe(initialCollectingChunks);
                expect(JSON.stringify(log.mock.calls)).not.toContain(body);
                expect(JSON.stringify(log.mock.calls)).toContain(id);

                fetchRemoteChunks.mockResolvedValue([createMockLeaf(id)]);
                chunkFetcher.queue = [id];
                await chunkFetcher.requestMissingChunks();
                expect(mockChunkManager.write).toHaveBeenCalledOnce();
                expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(EVENT_CHUNK_FETCHED, createMockLeaf(id));
                expect(collectingChunks.value).toBe(initialCollectingChunks);
            } finally {
                setGlobalLogFunction(defaultLogger);
            }
        });

        it.each([false, true])("waits for exclusive access before storing Chunks (destroyed=%s)", async (destroyed) => {
            const database = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
            const locked = promiseWithResolvers<void>();
            const release = promiseWithResolvers<void>();
            const waiting = promiseWithResolvers<void>();
            const id = "h:queued" as DocumentID;
            mockReplicatorService.getActiveReplicator.mockReturnValue({
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf(id)]),
            });
            chunkFetcher.destroy();
            chunkFetcher = new ChunkFetcher({
                chunkManager: {
                    ...mockChunkManager,
                    database: {
                        id: async () => {
                            waiting.resolve();
                            return await physicalDatabaseId(database);
                        },
                    },
                } as unknown as ChunkManager,
                replicatorService: mockReplicatorService as IReplicatorService,
                settingService: mockSettingService as ISettingService,
            });
            const exclusive = withExclusivePhysicalDatabaseWrite(database, async () => {
                locked.resolve();
                await release.promise;
            });
            await locked.promise;
            chunkFetcher.queue = [id];
            const fetching = chunkFetcher.requestMissingChunks();
            try {
                await waiting.promise;
                expect(mockChunkManager.write).not.toHaveBeenCalled();
                if (destroyed) {
                    chunkFetcher.destroy();
                }
                release.resolve();
                await fetching;
                expect(mockChunkManager.write).toHaveBeenCalledTimes(destroyed ? 0 : 1);
            } finally {
                release.resolve();
                await Promise.allSettled([exclusive, fetching]);
                await database.destroy();
            }
        });

        it("should handle no active replicator", async () => {
            mockReplicatorService.getActiveReplicator.mockReturnValue(null);

            chunkFetcher.queue = ["chunk-1" as DocumentID];

            await chunkFetcher.requestMissingChunks();

            expect(mockReplicatorService.getActiveReplicator).toHaveBeenCalled();
            expect(mockChunkManager.write).not.toHaveBeenCalled();
        });

        it("reports requested chunks as unavailable when the active provider has no individual chunk reader", async () => {
            mockReplicatorService.getActiveReplicator.mockReturnValue({} as any);
            chunkFetcher.queue = ["chunk-1" as DocumentID];

            await chunkFetcher.requestMissingChunks();

            expect(mockChunkManager.write).not.toHaveBeenCalled();
            expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(
                EVENT_MISSING_CHUNK_REMOTE,
                "chunk-1" as DocumentID
            );
        });

        it("should write fetched chunks to database", async () => {
            const chunks = [createMockLeaf("chunk-1"), createMockLeaf("chunk-2")];
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue(chunks),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = ["chunk-1" as DocumentID, "chunk-2" as DocumentID];

            await chunkFetcher.requestMissingChunks();

            expect(mockChunkManager.write).toHaveBeenCalledWith(
                chunks,
                { skipCache: true, force: true },
                "ChunkFetcher" as DocumentID
            );
        });

        it("should emit EVENT_CHUNK_FETCHED for successfully fetched chunks", async () => {
            const chunks = [createMockLeaf("chunk-1")];
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue(chunks),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = ["chunk-1" as DocumentID];

            await chunkFetcher.requestMissingChunks();

            expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(EVENT_CHUNK_FETCHED, chunks[0]);
        });

        it("should emit EVENT_MISSING_CHUNK_REMOTE for missing chunks", async () => {
            vi.useFakeTimers();
            try {
                const chunks = [createMockLeaf("chunk-1")];
                const mockReplicator = {
                    fetchRemoteChunks: vi.fn().mockResolvedValue(chunks),
                };
                mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

                chunkFetcher.queue = ["chunk-1" as DocumentID, "chunk-2" as DocumentID];

                const request = chunkFetcher.requestMissingChunks();
                expect(collectingChunks.value).toBe(initialCollectingChunks + 2);
                await vi.waitFor(() => expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledOnce());

                expect(collectingChunks.value).toBe(initialCollectingChunks + 1);
                expect(mockChunkManager.emitEvent).not.toHaveBeenCalledWith(
                    EVENT_MISSING_CHUNK_REMOTE,
                    "chunk-2" as DocumentID
                );

                await vi.advanceTimersByTimeAsync(1_000);
                expect(collectingChunks.value).toBe(initialCollectingChunks + 1);
                expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledOnce();
                await vi.advanceTimersByTimeAsync(2_000);
                await request;

                expect(collectingChunks.value).toBe(initialCollectingChunks);
                expect(mockReplicator.fetchRemoteChunks).toHaveBeenNthCalledWith(2, ["chunk-2"], false);
                expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(
                    EVENT_MISSING_CHUNK_REMOTE,
                    "chunk-2" as DocumentID
                );
                expect(mockChunkManager.emitEvent).not.toHaveBeenCalledWith(
                    EVENT_MISSING_CHUNK_REMOTE,
                    "chunk-1" as DocumentID
                );
            } finally {
                vi.useRealTimers();
            }
        });

        it("should not retry after destruction during the remote-missing delay", async () => {
            vi.useFakeTimers();
            try {
                const mockReplicator = {
                    fetchRemoteChunks: vi.fn().mockResolvedValue([]),
                };
                mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);
                const id = "chunk-1" as DocumentID;
                chunkFetcher.queue = [id];

                const request = chunkFetcher.requestMissingChunks();
                await vi.waitFor(() => expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledOnce());
                expect(deliveryCoordinator.isActivityActiveFor(id)).toBe(true);
                expect(collectingChunks.value).toBe(initialCollectingChunks + 1);

                chunkFetcher.destroy();
                expect(deliveryCoordinator.isActivityActiveFor(id)).toBe(false);
                expect(collectingChunks.value).toBe(initialCollectingChunks);

                await vi.advanceTimersByTimeAsync(3_000);
                await request;

                expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledOnce();
            } finally {
                vi.useRealTimers();
            }
        });

        it("should not settle a replacement claim when an expired request returns unavailable", async () => {
            vi.useFakeTimers();
            const firstFetch = promiseWithResolvers<false>();
            const secondFetch = promiseWithResolvers<EntryLeaf[]>();
            try {
                chunkFetcher.options.deliveryStallTimeoutMs = 200;
                const id = "chunk-1" as DocumentID;
                const fetchRemoteChunks = vi
                    .fn()
                    .mockImplementationOnce(() => firstFetch.promise)
                    .mockImplementationOnce(() => secondFetch.promise);
                mockReplicatorService.getActiveReplicator.mockReturnValue({ fetchRemoteChunks } as any);

                chunkFetcher.onEvent([id]);
                await vi.advanceTimersByTimeAsync(1);
                expect(fetchRemoteChunks).toHaveBeenCalledOnce();
                expect(collectingChunks.value).toBe(initialCollectingChunks + 1);
                await vi.advanceTimersByTimeAsync(200);
                expect(deliveryCoordinator.isClaimActiveFor(id)).toBe(false);
                expect(collectingChunks.value).toBe(initialCollectingChunks);

                chunkFetcher.onEvent([id]);
                await vi.advanceTimersByTimeAsync(1);
                expect(fetchRemoteChunks).toHaveBeenCalledTimes(2);
                expect(collectingChunks.value).toBe(initialCollectingChunks + 1);

                firstFetch.resolve(false);
                await vi.advanceTimersByTimeAsync(0);

                expect(mockChunkManager.emitEvent).not.toHaveBeenCalledWith(EVENT_MISSING_CHUNK_REMOTE, id);
                expect(deliveryCoordinator.isClaimActiveFor(id)).toBe(true);
                expect(collectingChunks.value).toBe(initialCollectingChunks + 1);
                secondFetch.resolve([createMockLeaf(id)]);
                await vi.advanceTimersByTimeAsync(0);
                expect(deliveryCoordinator.isClaimActiveFor(id)).toBe(false);
                expect(collectingChunks.value).toBe(initialCollectingChunks);
            } finally {
                firstFetch.resolve(false);
                secondFetch.resolve([createMockLeaf("chunk-1")]);
                await vi.advanceTimersByTimeAsync(0);
                vi.useRealTimers();
            }
        });

        it("should filter out invalid chunks", async () => {
            const chunks = [
                createMockLeaf("chunk-1"),
                { _id: "chunk-2" }, // Missing data field
                { data: "some-data" }, // Missing _id field
            ];
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue(chunks),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = ["chunk-1" as DocumentID, "chunk-2" as DocumentID];

            await chunkFetcher.requestMissingChunks();

            expect(mockChunkManager.write).toHaveBeenCalledWith(
                [chunks[0]],
                { skipCache: true, force: true },
                "ChunkFetcher" as DocumentID
            );
            expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledOnce();
            expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(
                EVENT_MISSING_CHUNK_REMOTE,
                "chunk-2" as DocumentID
            );
        });

        it("should respect interval between requests", async () => {
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf("chunk-1")]),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = ["chunk-1" as DocumentID];
            chunkFetcher.previousRequestTime = Date.now() - 50; // 50ms ago

            const startTime = Date.now();
            await chunkFetcher.requestMissingChunks();
            const endTime = Date.now();

            // Should have waited at least 50ms (100ms interval - 50ms since last request)
            expect(endTime - startTime).toBeGreaterThanOrEqual(40);
        });

        it("should recheck the request interval after another batch runs during the retry delay", async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date(100_000));
            try {
                const starts: number[] = [];
                const fetchRemoteChunks = vi.fn(async (ids: string[]) => {
                    starts.push(Date.now());
                    return starts.length === 1 ? [] : ids.map((id) => createMockLeaf(id));
                });
                mockReplicatorService.getActiveReplicator.mockReturnValue({ fetchRemoteChunks } as any);

                chunkFetcher.queue = ["chunk-1" as DocumentID];
                const first = chunkFetcher.requestMissingChunks();
                await vi.advanceTimersByTimeAsync(0);
                expect(fetchRemoteChunks).toHaveBeenCalledOnce();

                await vi.advanceTimersByTimeAsync(1_950);
                chunkFetcher.queue.push("chunk-2" as DocumentID);
                await chunkFetcher.requestMissingChunks();

                await vi.advanceTimersByTimeAsync(50);
                expect(fetchRemoteChunks).toHaveBeenCalledTimes(2);

                await vi.advanceTimersByTimeAsync(50);
                await first;
                expect(fetchRemoteChunks).toHaveBeenNthCalledWith(3, ["chunk-1"], false);
                expect(starts).toEqual([100_000, 101_950, 102_050]);
            } finally {
                vi.useRealTimers();
            }
        });

        it("should space requests whose interval waits finish together", async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date(100_000));
            try {
                const starts: number[] = [];
                const fetchRemoteChunks = vi.fn(async (ids: string[]) => {
                    starts.push(Date.now());
                    return ids.map((id) => createMockLeaf(id));
                });
                mockReplicatorService.getActiveReplicator.mockReturnValue({ fetchRemoteChunks } as any);
                chunkFetcher.previousRequestTime = Date.now();

                chunkFetcher.queue = ["chunk-1" as DocumentID];
                const first = chunkFetcher.requestMissingChunks();
                chunkFetcher.queue = ["chunk-2" as DocumentID];
                const second = chunkFetcher.requestMissingChunks();

                await vi.advanceTimersByTimeAsync(100);
                expect(fetchRemoteChunks).toHaveBeenCalledOnce();
                await vi.advanceTimersByTimeAsync(100);
                await Promise.all([first, second]);
                expect(starts).toEqual([100_100, 100_200]);
            } finally {
                vi.useRealTimers();
            }
        });

        it("should handle write errors gracefully", async () => {
            const chunks = [createMockLeaf("chunk-1")];
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue(chunks),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);
            (mockChunkManager.write as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Write failed"));

            chunkFetcher.queue = ["chunk-1" as DocumentID];

            await expect(chunkFetcher.requestMissingChunks()).resolves.not.toThrow();
        });

        it("should decrement currentProcessing after completion", async () => {
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue([createMockLeaf("chunk-1")]),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = ["chunk-1" as DocumentID];

            expect(chunkFetcher.currentProcessing).toBe(0);
            const promise = chunkFetcher.requestMissingChunks();
            expect(chunkFetcher.currentProcessing).toBe(1);
            await promise;
            expect(chunkFetcher.currentProcessing).toBe(0);
        });

        it("should trigger next request if queue has remaining items", async () => {
            // Create more than BATCH_SIZE (100) items to force multiple requests
            const chunkIds = Array.from({ length: 150 }, (_, i) => `chunk-${i}` as DocumentID);
            const firstBatch = chunkIds.slice(0, 100).map((id) => createMockLeaf(id));

            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue(firstBatch),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = [...chunkIds];

            await chunkFetcher.requestMissingChunks();

            // Wait for setTimeout to trigger the next request
            await new Promise((resolve) => setTimeout(resolve, 150));

            // Should have been called twice: once for first 100, once for remaining 50
            expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledTimes(2);
        });

        it("should handle batch size correctly", async () => {
            const chunks = Array.from({ length: 150 }, (_, i) => createMockLeaf(`chunk-${i}`));
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue(chunks.slice(0, 100)),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            chunkFetcher.queue = chunks.map((c) => c._id);

            await chunkFetcher.requestMissingChunks();

            // Should request only 100 chunks (BATCH_SIZE)
            expect(mockReplicator.fetchRemoteChunks).toHaveBeenCalledWith(
                expect.arrayContaining(chunks.slice(0, 100).map((c) => c._id)),
                false
            );
            expect(mockReplicator.fetchRemoteChunks.mock.calls[0][0]).toHaveLength(100);
            // Remaining 50 chunks should still be in queue
            expect(chunkFetcher.queue).toHaveLength(50);
        });

        it("reports a rejected legacy remote-read result without treating it as confirmed absence", async () => {
            const mockReplicator = {
                fetchRemoteChunks: vi.fn().mockResolvedValue(false),
            };
            mockReplicatorService.getActiveReplicator.mockReturnValue(mockReplicator as any);

            const requestIDs = ["chunk-1" as DocumentID, "chunk-2" as DocumentID];
            chunkFetcher.queue = [...requestIDs];

            await chunkFetcher.requestMissingChunks();

            expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(EVENT_CHUNK_FAILED, { id: "chunk-1", failure: { resources: ["remote"], cause: false } });
            expect(mockChunkManager.emitEvent).toHaveBeenCalledWith(EVENT_CHUNK_FAILED, { id: "chunk-2", failure: { resources: ["remote"], cause: false } });
        });
    });
});
