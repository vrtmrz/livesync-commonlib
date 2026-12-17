// ControlService is meta-service.
//
// As the name suggests, it is responsible for multiple services related things.
// In the other word, it is orchestrating services.

import { LOG_LEVEL_URGENT, LOG_LEVEL_VERBOSE } from "octagonal-wheels/common/logger";
import type { FilePathWithPrefix } from "@lib/common/types";
import { createInstanceLogFunction } from "@lib/services/lib/logUtils";
import type { APIService } from "./APIService";
import type { DatabaseService } from "./DatabaseService";
import type {
    IControlService,
    IDatabaseEventService,
    IFileProcessingService,
    IReplicatorService,
    ISettingService,
} from "./IService";
import { ServiceBase, type ServiceContext } from "./ServiceBase";
import {
    VaultScanResults,
    type OfflineDeletionLimitReport,
    type StartupScanPolicy,
    type VaultScanResult,
} from "./VaultScanResult.ts";
import { EVENT_PLATFORM_UNLOADED, EVENT_PLUGIN_UNLOADED } from "@lib/events/coreEvents";
import { cancelAllPeriodicTask, cancelAllTasks } from "octagonal-wheels/concurrency/task";
import { stopAllRunningProcessors } from "octagonal-wheels/concurrency/processor";
import { promiseWithResolvers, type PromiseWithResolvers } from "octagonal-wheels/promises";
import type { AppLifecycleService } from "./AppLifecycleService";

export type { StartupScanPolicy } from "./VaultScanResult.ts";

// ControlService can depend on any service.
export interface ControlServiceDependencies {
    appLifecycleService: AppLifecycleService;
    replicatorService: IReplicatorService;
    settingService: ISettingService;
    databaseService: DatabaseService;
    fileProcessingService: IFileProcessingService;
    APIService: APIService;
    databaseEventService: IDatabaseEventService;
}

/**
 * The ControlService provides methods for controlling the overall behaviour of the plugin, such as applying settings or handling lifecycle events.
 */
export class ControlService<T extends ServiceContext = ServiceContext>
    extends ServiceBase<T>
    implements IControlService
{
    protected services: ControlServiceDependencies;
    protected _log: ReturnType<typeof createInstanceLogFunction>;
    protected _unloaded = false;
    protected _activated: PromiseWithResolvers<boolean>;

    /**
     * Check if the plug-in has been unloaded.
     */
    hasUnloaded(): boolean {
        return this._unloaded;
    }

    constructor(context: T, dependencies: ControlServiceDependencies) {
        super(context);
        this.services = dependencies;
        this._log = createInstanceLogFunction("ControlService", this.services.APIService);
        this._activated = promiseWithResolvers();
        this.services.appLifecycleService.onLoaded.addHandler(() => {
            this.onActivated();
            return Promise.resolve(true);
        });
    }

    get activated() {
        return this._activated.promise;
    }

    private onActivated() {
        this._activated.resolve(true);
    }

    /** Regular start-up policy; hosts override for operation-specific behaviour. */
    protected getStartupScanPolicy(): StartupScanPolicy {
        return { strictContentCheck: true, ignoreSuspending: false, continueOnFileFailure: true };
    }

    /**
     * Decide whether to record the offline deletions which stopped the start-up scan.
     * @param report - The paths which the stopped scan would have recorded as deleted, and its limit.
     * @returns True only when a person has reviewed these paths and confirmed that the deletions are intended.
     * @remarks The default keeps the start-up stopped. A host which can ask a person overrides this. A host which
     * cannot ask can use it to say how its operator allows the deletions for one run.
     */
    protected reviewOfflineDeletionsAtStartup(_report: OfflineDeletionLimitReport): Promise<boolean> {
        return Promise.resolve(false);
    }

    /**
     * Prepare the local database for ordinary start-up.
     * @returns The outcome of the last start-up scan.
     * @remarks When the scan stops at its offline deletion limit, the host reviews the reported paths. After a
     * confirmation the scan runs again with the paths of that review, and records the deletions only when every
     * missing file is among them. A review can take any length of time, so another file can be missing by then:
     * the scan then stops again, and the host reviews again.
     */
    async prepareDatabaseForStartup(): Promise<VaultScanResult> {
        const policy = this.getStartupScanPolicy();
        const stopped: { report?: OfflineDeletionLimitReport } = {};
        const confirmed = new Set<FilePathWithPrefix>();
        const scan = async () => {
            stopped.report = undefined;
            return await this.services.databaseEventService.initialiseDatabase(
                false,
                false,
                policy.ignoreSuspending,
                policy.continueOnFileFailure,
                {
                    strictContentCheck: policy.strictContentCheck,
                    ...(policy.onReflectionFailed ? { onReflectionFailed: policy.onReflectionFailed } : {}),
                    ...(policy.ignoreOfflineDeletionLimit === true ? { ignoreOfflineDeletionLimit: true } : {}),
                    ...(confirmed.size > 0 ? { confirmedOfflineDeletions: new Set(confirmed) } : {}),
                    onOfflineDeletionLimitExceeded: (report) => {
                        stopped.report = report;
                    },
                }
            );
        };
        let result = await scan();
        while (result === VaultScanResults.FAILED && stopped.report !== undefined) {
            const report = stopped.report;
            // A scan stops only when a path is not confirmed. Without one, there is nothing to review.
            if (report.paths.every((path) => confirmed.has(path))) {
                return result;
            }
            if (!(await this.hasConfirmedOfflineDeletions(report))) {
                return result;
            }
            // Only the paths of the last review are confirmed.
            confirmed.clear();
            for (const path of report.paths) {
                confirmed.add(path);
            }
            result = await scan();
        }
        return result;
    }

    /** Ask the host for its review, and take a review which fails as no confirmation. */
    private async hasConfirmedOfflineDeletions(report: OfflineDeletionLimitReport): Promise<boolean> {
        try {
            return (await this.reviewOfflineDeletionsAtStartup(report)) === true;
        } catch (error) {
            this._log("The review of offline deletions failed, so the start-up stays stopped.", LOG_LEVEL_VERBOSE);
            this._log(error, LOG_LEVEL_VERBOSE);
            return false;
        }
    }

    /**
     * Apply current settings to reflect the changes immediately.
     * @returns
     */
    async applySettings() {
        await this.services.appLifecycleService.onSuspending();
        await this.services.settingService.onBeforeRealiseSetting();
        this.services.databaseService.localDatabase.refreshSettings();
        if (!(await this.services.fileProcessingService.commitPendingFileEvents())) {
            throw new Error("Pending local file operations could not be completed before applying settings");
        }
        await this.services.settingService.onRealiseSetting();
        // disable all sync temporary.
        if (this.services.appLifecycleService.isSuspended()) return;
        await this.services.appLifecycleService.onResuming();
        await this.services.appLifecycleService.onResumed();
        await this.services.settingService.onSettingRealised();
    }

    private async _onLiveSyncUnload(): Promise<void> {
        this.context.events.emitEvent(EVENT_PLUGIN_UNLOADED);
        const prepared = await this.services.appLifecycleService.onBeforeUnload();
        if (!prepared) this._log("Unload preparation failed; pending storage work may require recovery", LOG_LEVEL_URGENT);
        await Promise.resolve(this.services.appLifecycleService.onAppUnload());
        cancelAllPeriodicTask();
        cancelAllTasks();
        stopAllRunningProcessors();
        await this.services.appLifecycleService.onUnload();
        this._unloaded = true;
        await this.services.databaseService.closeDatabase();
        this.context.events.emitEvent(EVENT_PLATFORM_UNLOADED);
        this.context.events.offAll();
        this._log(this.context.translate("moduleLiveSyncMain.logUnloadingPlugin"));
        if (!prepared) throw new Error("Unload preparation failed");
        return;
    }

    /**
     * Called when the plugin is loaded. It will trigger the app lifecycle event onLoad.
     * Main process should be called in onReady.
     * @returns
     */
    async onLoad() {
        if (!(await this.services.appLifecycleService.onLoad())) {
            this._log("Self-hosted LiveSync cannot be initialised, exiting loading.", LOG_LEVEL_URGENT);
            return false;
        }
        return true;
    }
    /**
     * Main entry point of the plugin. It will trigger the app lifecycle event onReady.
     * Usually it should be called on `app.workspace.onLayoutReady`
     * @returns
     */
    async onReady() {
        return await this.services.appLifecycleService.onReady();
    }

    /**
     * On unload event of the plugin. It will trigger the app lifecycle event onUnload.
     * @returns
     */
    async onUnload() {
        return await this._onLiveSyncUnload();
    }
}
