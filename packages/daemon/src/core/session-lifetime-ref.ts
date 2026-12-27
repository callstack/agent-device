/**
 * A session's address plus the identity of its lifetime: the store resolves currency by comparing
 * the captured lifetime object, so any holder of a captured ref can prove which lifetime it named.
 * `SessionRef` extends this with the captured record; request-internal bindings carry only this
 * identity, which keeps request types below the session record in the type graph.
 */
export type SessionLifetimeRef = Readonly<{
  address: string;
  lifetime: Readonly<{ journalId: string }>;
}>;
