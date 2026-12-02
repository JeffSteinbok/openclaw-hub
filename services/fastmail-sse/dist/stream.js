/**
 * SSE stream connection — connect to JMAP EventSource and process changes.
 */
import { log, EVENT_URL } from "./config.js";
import { fetchNewEmails, markAsRead } from "./jmap.js";
import { emailToEnvelope } from "./email.js";
import { FastmailProviderClient } from "./provider.js";
import { loadState, saveState } from "./state.js";
import { dispatchResults } from "./dispatch.js";
import { logPipelineEvent } from "./logger.js";
import { executeRules } from "carapace-mail-runtime";
import { homedir } from "node:os";
import { join } from "node:path";
const PIPELINE_WORKSPACE = join(homedir(), ".openclaw/services/mail-runtime");
const MAX_DELIVERY_ATTEMPTS = 3;
// ── Notify (process single email) ────────────────────────────
async function notify(email, options) {
    const envelope = emailToEnvelope(email, options.accountId);
    const provider = new FastmailProviderClient(options.token, log);
    const [matched, results] = await executeRules(envelope, options.pipelineRules, options.registry, provider, {
        workspace: PIPELINE_WORKSPACE,
        logger: (message) => {
            // The pinned runtime reports caught action, body and attachment errors
            // through this callback. Turn them back into delivery failures.
            if (message.startsWith("error in mail action "))
                throw new Error(message);
            log(message);
        },
        config: options.runtimeConfig,
    });
    logPipelineEvent(envelope, matched, results);
    dispatchResults(results, {
        channel: options.notifyChannel,
        target: options.notifyTarget,
    });
}
// ── SSE stream ───────────────────────────────────────────────
export async function stream(token, config) {
    const state = loadState();
    const emailStates = state.EmailStates ??= {};
    const deliveredIds = state.DeliveredEmailIds ??= {};
    const accounts = config.runtimeConfig["accounts"];
    async function reconcile(accountId, oldState) {
        const result = await fetchNewEmails(token, accountId, oldState, config.inboxIds);
        const delivered = deliveredIds[accountId] ??= [];
        const seen = new Set(delivered);
        const failures = Object.assign(Object.create(null), state.FailedEmailAttempts?.[accountId]);
        const handled = [];
        try {
            for (const email of result.emails) {
                const attempts = failures[email.id] ?? 0;
                if (seen.has(email.id) || attempts >= MAX_DELIVERY_ATTEMPTS)
                    continue;
                try {
                    await notify(email, { ...config, accountId, token });
                }
                catch (error) {
                    const attempt = failures[email.id] = attempts + 1;
                    (state.FailedEmailAttempts ??= {})[accountId] = failures;
                    saveState(state);
                    log(`mail delivery failed for ${accountId}/${email.id} (attempt ${attempt}/${MAX_DELIVERY_ATTEMPTS}): ${error}`);
                    if (attempt < MAX_DELIVERY_ATTEMPTS)
                        throw error;
                    log(`mail delivery retries exhausted for ${accountId}/${email.id}; advancing without delivery`);
                    continue;
                }
                if (attempts > 0 && state.FailedEmailAttempts) {
                    delete failures[email.id];
                    if (Object.keys(failures).length)
                        state.FailedEmailAttempts[accountId] = failures;
                    else
                        delete state.FailedEmailAttempts[accountId];
                    if (!Object.keys(state.FailedEmailAttempts).length)
                        delete state.FailedEmailAttempts;
                }
                seen.add(email.id);
                delivered.push(email.id);
                handled.push(email.id);
                // Persist before advancing the cursor so a retry can skip prior deliveries.
                saveState(state);
            }
        }
        finally {
            if (handled.length && accounts?.[accountId]?.mark_read === true) {
                await markAsRead(token, accountId, handled);
            }
        }
        emailStates[accountId] = result.newState;
        saveState(state);
    }
    // Seed missing accounts from legacy single-account state
    for (const acctId of config.accountIds) {
        if (!(acctId in emailStates) && state.Email) {
            emailStates[acctId] = state.Email;
        }
    }
    for (const acctId of config.accountIds) {
        log(`connecting account ${acctId.slice(0, 8)} (previous state: ${emailStates[acctId] ?? "first run"})`);
    }
    const resp = await fetch(EVENT_URL, {
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: "text/event-stream",
        },
    });
    if (!resp.ok || !resp.body) {
        throw new Error(`SSE connection failed: ${resp.status}`);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        // Reconnects must retry a saved cursor even if the mailbox sends no new push.
        for (const accountId of config.accountIds) {
            const oldState = emailStates[accountId];
            if (oldState)
                await reconcile(accountId, oldState);
        }
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const rawLine of lines) {
                const line = rawLine.trimEnd();
                if (!line ||
                    line.startsWith(":") ||
                    line.startsWith("event:") ||
                    line.startsWith("id:"))
                    continue;
                if (!line.startsWith("data:"))
                    continue;
                let data;
                try {
                    data = JSON.parse(line.slice(5).trim());
                }
                catch {
                    continue;
                }
                const changed = data["changed"] ?? {};
                for (const accountId of config.accountIds) {
                    const newState = changed[accountId]?.["Email"];
                    if (!newState || newState === emailStates[accountId])
                        continue;
                    const oldState = emailStates[accountId];
                    if (oldState) {
                        await reconcile(accountId, oldState);
                    }
                    else {
                        log(`initial state [${accountId.slice(0, 8)}]: ${newState}`);
                        emailStates[accountId] = newState;
                        saveState(state);
                    }
                }
            }
        }
    }
    finally {
        await reader.cancel().catch(() => { });
    }
}
