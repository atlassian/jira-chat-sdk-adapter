/**
 * Shared fakes for Jira API answers the adapter needs at startup: a service
 * account from GET /myself, and least-privilege permissions from
 * GET /mypermissions.
 */

/** Permissions of a safe bot: no admin rights, can browse and comment. */
export const SAFE_PERMISSIONS = {
	permissions: {
		ADMINISTER: { key: "ADMINISTER", havePermission: false },
		ADMINISTER_PROJECTS: { key: "ADMINISTER_PROJECTS", havePermission: false },
		BROWSE_PROJECTS: { key: "BROWSE_PROJECTS", havePermission: true },
		ADD_COMMENTS: { key: "ADD_COMMENTS", havePermission: true },
		EDIT_OWN_COMMENTS: { key: "EDIT_OWN_COMMENTS", havePermission: true },
		EDIT_ALL_COMMENTS: { key: "EDIT_ALL_COMMENTS", havePermission: false },
		DELETE_ALL_COMMENTS: { key: "DELETE_ALL_COMMENTS", havePermission: false },
	},
};

/** A GET /myself answer for a service account. */
export function serviceAccount(overrides: Record<string, unknown> = {}) {
	return { accountId: "bot-1", displayName: "Bot", accountType: "app", ...overrides };
}

/** Whether a URL is the startup permissions check. */
export function isPermissionsCheck(url: string): boolean {
	return url.includes("/rest/api/3/mypermissions");
}

/** Answers the permissions check, or returns undefined for any other URL. */
export function permissionsReply(
	url: string,
	permissions: unknown = SAFE_PERMISSIONS,
): Response | undefined {
	return isPermissionsCheck(url) ? Response.json(permissions) : undefined;
}
