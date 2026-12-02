/**
 * JMAP HTTP client functions.
 */
import { JMAP_API, EMAIL_PROPS } from "./config.js";
import { log } from "./config.js";
// ── JMAP API call ────────────────────────────────────────────
export async function jmap(token, calls) {
    const body = JSON.stringify({
        using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
        methodCalls: calls,
    });
    const resp = await fetch(JMAP_API, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body,
    });
    if (!resp.ok) {
        throw new Error(`JMAP API error: ${resp.status} ${resp.statusText}`);
    }
    return (await resp.json());
}
// ── Session ──────────────────────────────────────────────────
export async function getJmapSession(token) {
    const resp = await fetch("https://api.fastmail.com/jmap/session", {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
        throw new Error(`JMAP session error: ${resp.status} ${resp.statusText}`);
    }
    return (await resp.json());
}
// ── Fetch new emails ─────────────────────────────────────────
const GET_BATCH_SIZE = 50;
const QUERY_PAGE_SIZE = 100;
function methodArgs(response, label) {
    const [name, args] = response.methodResponses[0];
    if (name === label)
        return args;
    throw new Error(`JMAP ${label} error: ${String(args["type"] ?? name)}`);
}
function emailState(value) {
    if (typeof value !== "string" || !value)
        throw new Error("Missing JMAP Email state");
    return value;
}
async function resyncEmails(token, accountId, inboxIds) {
    // Capture the Email state before listing. Changes during the scan will be
    // replayed from this checkpoint, even if the SSE push arrived earlier.
    const snapshot = await jmap(token, [["Email/get", { accountId, ids: [] }, "snapshot"]]);
    const state = emailState(methodArgs(snapshot, "Email/get")["state"]);
    // Configured mailbox IDs are shared across accounts. Query only IDs
    // present in this account.
    const mailboxes = await jmap(token, [
        ["Mailbox/get", { accountId, ids: inboxIds, properties: ["id"] }, "mailboxes"],
    ]);
    const monitored = methodArgs(mailboxes, "Mailbox/get")["list"];
    const ids = new Set();
    for (const { id: inMailbox } of monitored) {
        let position = 0;
        let queryState;
        while (true) {
            const response = await jmap(token, [
                ["Email/query", { accountId, filter: { inMailbox }, position, limit: QUERY_PAGE_SIZE }, "query"],
            ]);
            const page = methodArgs(response, "Email/query");
            const currentState = emailState(page["queryState"]);
            if (queryState !== undefined && queryState !== currentState) {
                throw new Error("Mailbox changed during full JMAP resync");
            }
            queryState = currentState;
            const batch = page["ids"];
            if (batch.length === 0)
                break;
            batch.forEach((id) => ids.add(id));
            position += batch.length;
        }
    }
    return { ids: [...ids], state };
}
export async function fetchNewEmails(token, accountId, oldState, inboxIds) {
    const candidates = new Set();
    let sinceState = oldState;
    let resynced = false;
    while (true) {
        const result = await jmap(token, [
            ["Email/changes", { accountId, sinceState }, "changes"],
        ]);
        const [name, args] = result.methodResponses[0];
        if (name === "error" && ["cannotCalculateChanges", "invalidArguments"].includes(String(args["type"])) && !resynced) {
            log(`warn: cannot use Email state for ${accountId.slice(0, 8)}; resyncing monitored mailboxes`);
            const snapshot = await resyncEmails(token, accountId, inboxIds);
            snapshot.ids.forEach((id) => candidates.add(id));
            sinceState = snapshot.state;
            resynced = true;
            continue;
        }
        const changes = methodArgs(result, "Email/changes");
        (changes["created"] ?? []).forEach((id) => candidates.add(id));
        // A message can move between monitored mailboxes while the snapshot is
        // scanning them. Recheck updated IDs against their current membership.
        if (resynced)
            (changes["updated"] ?? []).forEach((id) => candidates.add(id));
        const nextState = emailState(changes["newState"]);
        if (changes["hasMoreChanges"] && nextState === sinceState) {
            throw new Error("JMAP changes cursor did not advance");
        }
        sinceState = nextState;
        if (!changes["hasMoreChanges"])
            break;
    }
    const ids = [...candidates];
    const emails = [];
    for (let i = 0; i < ids.length; i += GET_BATCH_SIZE) {
        const getResult = await jmap(token, [
            [
                "Email/get",
                {
                    accountId,
                    ids: ids.slice(i, i + GET_BATCH_SIZE),
                    properties: [...EMAIL_PROPS, "mailboxIds"],
                    bodyProperties: ["partId", "type"],
                    fetchTextBodyValues: true,
                    fetchHTMLBodyValues: true,
                    maxBodyValueBytes: 50000,
                },
                "get",
            ],
        ]);
        const got = methodArgs(getResult, "Email/get");
        emails.push(...(got["list"] ?? []));
    }
    const monitored = new Set(inboxIds);
    const filtered = [];
    for (const e of emails) {
        const emailMailboxes = new Set(Object.keys(e.mailboxIds ?? {}));
        const intersection = [...monitored].filter((id) => emailMailboxes.has(id));
        if (intersection.length > 0) {
            e._matched_mailbox = intersection[0];
            e._account_id = accountId;
            filtered.push(e);
        }
    }
    return { emails: filtered, newState: sinceState };
}
// ── Mark as read ─────────────────────────────────────────────
export async function markAsRead(token, accountId, emailIds) {
    if (emailIds.length === 0)
        return;
    const updates = {};
    for (const eid of emailIds) {
        updates[eid] = { "keywords/$seen": true };
    }
    try {
        const response = await jmap(token, [
            ["Email/set", { accountId, update: updates }, "mark"],
        ]);
        const result = methodArgs(response, "Email/set");
        const updated = Object.keys(result["updated"] ?? {}).length;
        log(`marked ${updated} of ${emailIds.length} email(s) as read`);
    }
    catch (e) {
        log(`warn: failed to mark as read: ${e}`);
    }
}
// ── Mailbox names ────────────────────────────────────────────
export async function getMailboxNames(token, accountId, inboxIds) {
    try {
        const result = await jmap(token, [
            [
                "Mailbox/get",
                {
                    accountId,
                    ids: inboxIds,
                    properties: ["name", "id"],
                },
                "mbox",
            ],
        ]);
        const mailboxes = result.methodResponses[0][1]["list"] ?? [];
        const names = {};
        for (const mb of mailboxes) {
            names[mb.id] = mb.name ?? mb.id;
        }
        return names;
    }
    catch (e) {
        log(`warn: failed to fetch mailbox names for ${accountId.slice(0, 8)}: ${e}`);
        return {};
    }
}
