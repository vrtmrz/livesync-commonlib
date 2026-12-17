import { _fetch } from "@lib/common/coreEnvFunctions.ts";
import { generateBasicAuthHeader, generateBasicCredentials } from "@lib/replication/httplib.ts";

export const isValidRemoteCouchDBURI = (uri: string): boolean => {
    if (uri.startsWith("https://")) return true;
    if (uri.startsWith("http://")) return true;
    return false;
};

export function isCloudantURI(uri: string): boolean {
    if (uri.indexOf(".cloudantnosqldb.") !== -1 || uri.indexOf(".cloudant.com") !== -1) return true;
    return false;
}

export function isErrorOfMissingDoc(ex: unknown): boolean {
    return (ex && (ex as { status?: number }).status) == 404;
}

export const _requestToCouchDBFetch = async (
    baseUri: string,
    username: string,
    password: string,
    path?: string,
    body?: unknown,
    method?: string
) => {
    const transformedHeaders: Record<string, string> = {
        "content-type": "application/json",
    };
    const credentials = generateBasicCredentials(username, password);
    if (credentials.type === "basic") {
        transformedHeaders.authorization = await generateBasicAuthHeader(credentials);
    }
    const uri = `${baseUri}/${path}`;
    const requestParam = {
        url: uri,
        method: method || (body ? "PUT" : "GET"),
        headers: new Headers(transformedHeaders),
        contentType: "application/json",
        body: JSON.stringify(body),
    };
    return await _fetch(uri, requestParam);
};
