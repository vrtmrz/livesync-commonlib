import assert from "node:assert/strict";

export const advisory = "https://github.com/advisories/GHSA-w5hq-g745-h8pq";
export const pouchOverrides = {
    "pouchdb-core@9.0.0": { uuid: "11.1.1" },
    "pouchdb-utils@9.0.0": { uuid: "11.1.1" },
};

// npm reports the ancestors of affected packages too. Check the underlying
// advisory, then use npm explain to identify who requested each affected copy.
export function checkConsumerAudit(report, explainUuid) {
    assert.equal(report.auditReportVersion, 2, "Expected an npm audit v2 report.");
    const findings = Object.values(report.vulnerabilities);
    assert.equal(report.metadata.vulnerabilities.total, findings.length, "Incomplete npm audit report.");
    if (!findings.length) return;

    const causes = findings.flatMap(({ via }) => via.filter((item) => typeof item !== "string"));
    const details = causes.map(({ name, url }) => `${name} ${url}`).join(", ");
    const uuid = report.vulnerabilities.uuid;
    assert.ok(
        explainUuid &&
            uuid &&
            !uuid.isDirect &&
            causes.length === 1 &&
            causes[0].name === "uuid" &&
            causes[0].url === advisory &&
            causes[0].severity === "moderate",
        `Unexpected npm audit findings in the ${explainUuid ? "ordinary" : "overridden"} consumer: ${details}`
    );
    const copies = explainUuid();
    assert.ok(uuid.nodes.length > 0, "Expected the location of the affected uuid package.");
    for (const path of uuid.nodes) {
        const copy = copies.find(({ location }) => location === path);
        assert.equal(copy?.version, "8.3.2", `Review the affected uuid version at ${path}.`);
        assert.ok(copy.dependents.length > 0, `Missing dependents for ${path}.`);
        for (const { from, spec } of copy.dependents) {
            const parent = `${from.name}@${from.version}`;
            assert.ok(
                Object.hasOwn(pouchOverrides, parent) && spec === "8.3.2",
                `Review uuid dependency in ${parent}.`
            );
        }
    }
}
