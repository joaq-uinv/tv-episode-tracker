declare const userIdBrand: unique symbol;

/**
 * The id of an authenticated User. A plain string is not assignable to it:
 * a UserId is minted only from a verified session or a Linked Chat lookup
 * (src/security/mintUserId.ts), never from client input. Every user-owned
 * repository method takes one, so all reads and writes are scoped to that
 * User (docs/architecture.md §5).
 */
export type UserId = string & { readonly [userIdBrand]: true };
