import { describe, expect, it } from "vitest";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { withLocalGCTransition, withLocalMetadataWrite } from "./LocalMetadataWriteGate.ts";

describe("LocalMetadataWriteGate", () => {
    it("keeps idle Metadata writes parallel", async () => {
        const database = {};
        const firstEntered = promiseWithResolvers<void>();
        const secondEntered = promiseWithResolvers<void>();
        const release = promiseWithResolvers<void>();

        const first = withLocalMetadataWrite(database, async () => {
            firstEntered.resolve();
            await release.promise;
        });
        const second = withLocalMetadataWrite(database, async () => {
            secondEntered.resolve();
            await release.promise;
        });

        await Promise.all([firstEntered.promise, secondEntered.promise]);
        release.resolve();
        await Promise.all([first, second]);
    });

    it("drains active Metadata writes and queues later ones behind the transition", async () => {
        const database = {};
        const writeEntered = promiseWithResolvers<void>();
        const releaseWrite = promiseWithResolvers<void>();
        const transitionEntered = promiseWithResolvers<void>();
        const releaseTransition = promiseWithResolvers<void>();
        const laterWriteEntered = promiseWithResolvers<void>();
        const events: string[] = [];

        const activeWrite = withLocalMetadataWrite(database, async () => {
            events.push("active-write");
            writeEntered.resolve();
            await releaseWrite.promise;
        });
        await writeEntered.promise;

        const transition = withLocalGCTransition(database, async () => {
            events.push("transition");
            transitionEntered.resolve();
            await releaseTransition.promise;
        });
        const laterWrite = withLocalMetadataWrite(database, async () => {
            events.push("later-write");
            laterWriteEntered.resolve();
        });

        releaseWrite.resolve();
        await transitionEntered.promise;
        expect(events).toEqual(["active-write", "transition"]);

        releaseTransition.resolve();
        await Promise.all([activeWrite, transition, laterWrite]);
        await laterWriteEntered.promise;
        expect(events).toEqual(["active-write", "transition", "later-write"]);
    });

    it("releases the exclusive interval after a rejected transition", async () => {
        const database = {};
        const error = new Error("transition failed");

        await expect(withLocalGCTransition(database, async () => Promise.reject(error))).rejects.toBe(error);
        await expect(withLocalMetadataWrite(database, async () => "saved")).resolves.toBe("saved");
    });

    it("coordinates separate owners which share the same database handle", async () => {
        const database = {};
        const transitionEntered = promiseWithResolvers<void>();
        const releaseTransition = promiseWithResolvers<void>();
        const writeEntered = promiseWithResolvers<void>();
        let didWriteEnter = false;

        const transition = withLocalGCTransition(database, async () => {
            transitionEntered.resolve();
            await releaseTransition.promise;
        });
        await transitionEntered.promise;

        const write = withLocalMetadataWrite(database, async () => {
            didWriteEnter = true;
            writeEntered.resolve();
        });
        await Promise.resolve();
        expect(didWriteEnter).toBe(false);
        releaseTransition.resolve();
        await Promise.all([transition, write]);
        await writeEntered.promise;
        expect(didWriteEnter).toBe(true);
    });
});
