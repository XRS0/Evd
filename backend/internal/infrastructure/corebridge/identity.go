package corebridge

import "context"

// UserID returns only the identity validated by RequireAuth against the trusted
// core. Caller-supplied headers, cookies without validation, and unrelated
// context values never establish a product account identity.
func UserID(ctx context.Context) (string, bool) {
	user, ok := ctx.Value(userContextKey{}).(authenticatedUser)
	return user.ID, ok && user.ID != ""
}
