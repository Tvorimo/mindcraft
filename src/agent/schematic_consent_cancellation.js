// This registry holds cancellation and transition identity, not builder grants.
// Registration handles must remain private to the future approved-request owner.
const cancellations = new WeakMap();
const handles = new WeakMap();
const interrupts = new WeakMap();

export function setPendingSchematicCancellation(agent, cancel) {
    // Detach before invoking user code. A reentrant registration wins over this
    // replacement rather than being silently overwritten by the older caller.
    invalidatePendingSchematicConsent(agent);
    if (!cancel || cancellations.has(agent)) return null;
    const handle = Object.freeze({});
    const entry = { agent, cancel, handle, claimed: false, entered: false, cancelled: false };
    handles.set(handle, entry);
    cancellations.set(agent, entry);
    return handle;
}

export function invalidatePendingSchematicConsent(agent) {
    const entry = cancellations.get(agent);
    if (!entry) return;
    cancellations.delete(agent);
    entry.cancelled = true;
    try { entry.cancel(); } catch (error) { console.error('Schematic cancellation callback failed:', error); }
}

// Claim is synchronous and one-use, including when the subsequent start fails.
export function claimSchematicConsentTransition(agent, handle) {
    const entry = handles.get(handle);
    if (!entry || entry.agent !== agent || entry.claimed || entry.cancelled
        || cancellations.get(agent) !== entry) return false;
    entry.claimed = true;
    return true;
}

export function schematicConsentTransitionCurrent(agent, handle) {
    const entry = handles.get(handle);
    return !!entry && entry.agent === agent && entry.claimed && !entry.cancelled
        && cancellations.get(agent) === entry;
}

// Entry consumes the transition, not its in-flight cancellation registration.
export function finishSchematicConsentTransition(agent, handle) {
    if (!schematicConsentTransitionCurrent(agent, handle)) return false;
    const entry = handles.get(handle);
    if (entry.entered) return false;
    entry.entered = true;
    return true;
}

// Settlement never notifies and must not remove a newer registration.
export function releaseSchematicConsentTransition(agent, handle) {
    const entry = handles.get(handle);
    if (!entry || entry.agent !== agent) return;
    if (cancellations.get(agent) === entry) cancellations.delete(agent);
    entry.cancelled = true;
}

export function cancelSchematicConsentTransition(agent, handle) {
    if (schematicConsentTransitionCurrent(agent, handle)) invalidatePendingSchematicConsent(agent);
}

// Only the transition's own interrupt receives a one-call permit. Reentrant or
// later interrupts have no permit and therefore still invalidate consent.
export function schematicTransitionInterruptPermit(agent, handle) {
    if (!schematicConsentTransitionCurrent(agent, handle)) return null;
    const permit = Object.freeze({});
    interrupts.set(permit, { agent, handle });
    return permit;
}

// The manager has already invalidated the prior scope before stopping an old
// action. Its own interrupt must not invalidate a reentrantly registered scope.
export function schematicInvalidatedInterruptPermit(agent) {
    const permit = Object.freeze({});
    interrupts.set(permit, { agent, handle: null });
    return permit;
}

export function consumeSchematicTransitionInterrupt(agent, permit) {
    const entry = interrupts.get(permit);
    if (!entry) return false;
    interrupts.delete(permit);
    return entry.agent === agent && (entry.handle === null
        || schematicConsentTransitionCurrent(agent, entry.handle));
}
