/**
 * Setup URI sharing for maintained hosts.
 *
 * @packageDocumentation
 */

export {
    encodeSettingsToSetupURI,
    encodeTimeBoundSetupURI,
    getTimeBoundSetupURIUsableUntil,
    isTimeBoundSetupURIUsableNow,
    decodeSettingsFromSetupURI,
    decodeSetupURISettingsInput,
    decodeQRCodeSettingsInput,
    type TimeBoundSetupURIOptions,
    type TimeBoundSetupURIResult,
    type TimeBoundSetupURIMode,
} from "./API/processSetting.ts";
