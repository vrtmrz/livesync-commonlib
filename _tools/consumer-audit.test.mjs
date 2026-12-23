import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { advisory, checkConsumerAudit, pouchOverrides } from "./consumer-audit.mjs";

const clean = {
    auditReportVersion: 2,
    metadata: { vulnerabilities: { total: 0 } },
    vulnerabilities: {},
};
const known = {
    auditReportVersion: 2,
    metadata: { vulnerabilities: { total: 2 } },
    vulnerabilities: {
        uuid: {
            isDirect: false,
            nodes: ["node_modules/uuid"],
            via: [{ name: "uuid", url: advisory, severity: "moderate" }],
        },
        "pouchdb-core": { via: ["uuid"] },
    },
};
const copy = {
    location: "node_modules/uuid",
    version: "8.3.2",
    dependents: ["pouchdb-core", "pouchdb-utils"].map((name) => ({ from: { name, version: "9.0.0" }, spec: "8.3.2" })),
};

test("audits the exact scoped overrides shown in the README", async () => {
    const readme = await readFile(new URL("../readme.md", import.meta.url), "utf8");
    const section = readme.split("## npm audit and PouchDB 9.0.0")[1];
    const example = section.match(/```json\n([\s\S]+?)\n```/u);
    assert.deepEqual(JSON.parse(example[1]), { overrides: pouchOverrides });
});

test("accepts clean reports without requesting a dependency explanation", () => {
    checkConsumerAudit(clean, () => assert.fail());
    checkConsumerAudit(clean);
});

test("allows the known advisory only in the ordinary consumer", () => {
    checkConsumerAudit(known, () => [copy]);
    assert.throws(() => checkConsumerAudit(known), /overridden consumer/);
});

test("rejects additional advisories, severity increases and direct dependencies", () => {
    for (const change of [
        (uuid) => uuid.via.push({ name: "uuid", url: "another advisory" }),
        (uuid) => (uuid.via[0].severity = "high"),
        (uuid) => (uuid.isDirect = true),
    ]) {
        const report = structuredClone(known);
        change(report.vulnerabilities.uuid);
        assert.throws(() => checkConsumerAudit(report, () => [copy]), /Unexpected npm audit/);
    }
});

test("rejects an unrecognised parent even if it shares a hoisted copy", () => {
    const shared = structuredClone(copy);
    shared.dependents.push({ from: { name: "another-package", version: "9.0.0" }, spec: "8.3.2" });
    assert.throws(() => checkConsumerAudit(known, () => [shared]), /another-package/);
});

test("checks every reported location and rejects missing or changed versions", () => {
    const nested = structuredClone(known);
    nested.vulnerabilities.uuid.nodes.push("node_modules/other/node_modules/uuid");
    assert.throws(() => checkConsumerAudit(nested, () => [copy]), /affected uuid version/);
    assert.throws(() => checkConsumerAudit(known, () => [{ ...copy, version: "9.0.0" }]), /affected uuid version/);
});

test("does not treat registry failures or incomplete reports as clean", () => {
    assert.throws(() => checkConsumerAudit({ error: "audit unavailable" }), /audit v2/);
    assert.throws(() => checkConsumerAudit({ ...known, vulnerabilities: {} }), /Incomplete/);
});
