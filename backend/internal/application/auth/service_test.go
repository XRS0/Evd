package auth

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestAuthenticateRejectsUnregisteredSessions(t *testing.T) {
	t.Parallel()
	service, err := NewService("", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := service.Register("guest", "registered-password"); err != nil {
		t.Fatal(err)
	}

	for _, user := range []User{
		{ID: "guest_legacy-session", Username: "guest"},
		{ID: "unregistered-user", Username: "guest"},
		{Username: "guest"},
	} {
		t.Run(user.ID, func(t *testing.T) {
			const token = "seeded-session"
			service.sessions[token] = session{User: user, ExpiresAt: time.Now().Add(time.Hour)}
			if got, err := service.Authenticate(token); !errors.Is(err, ErrUnauthorized) || got != (User{}) {
				t.Fatalf("Authenticate = %+v, %v, want empty user and unauthorized", got, err)
			}
			if _, exists := service.sessions[token]; exists {
				t.Fatal("unregistered session was not removed")
			}
		})
	}
}

func TestRegisteredAccountsAuthenticateAndLogin(t *testing.T) {
	t.Parallel()
	for _, username := range []string{"member", "guest"} {
		t.Run(username, func(t *testing.T) {
			usersFile := filepath.Join(t.TempDir(), "users.json")
			service, err := NewService(usersFile, time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			const password = "registered-password"
			user, token, err := service.Register(username, password)
			if err != nil {
				t.Fatal(err)
			}
			if user.ID == "" || user.Username != username || token == "" {
				t.Fatalf("invalid registered account/session: %+v, %q", user, token)
			}
			if got, err := service.Authenticate(token); err != nil || got != user {
				t.Fatalf("registered session = %+v, %v, want %+v", got, err, user)
			}

			service, err = NewService(usersFile, time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := service.Login(username, "wrong-password"); !errors.Is(err, ErrInvalidCredentials) {
				t.Fatalf("wrong-password login = %v, want invalid credentials", err)
			}
			loggedIn, token, err := service.Login(username, password)
			if err != nil || loggedIn != user {
				t.Fatalf("persisted account login = %+v, %v, want %+v", loggedIn, err, user)
			}
			if got, err := service.Authenticate(token); err != nil || got != user {
				t.Fatalf("login session = %+v, %v, want %+v", got, err, user)
			}
			service.Logout(token)
			if _, err := service.Authenticate(token); !errors.Is(err, ErrUnauthorized) {
				t.Fatalf("logged-out session = %v, want unauthorized", err)
			}
		})
	}
}

func TestAuthenticateRejectsExpiredSession(t *testing.T) {
	s, err := NewService("", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	user := User{ID: "user_1", Username: "alice"}
	s.usersByID[user.ID] = storedUser{ID: user.ID}
	s.sessions["expired"] = session{User: user, ExpiresAt: time.Now().Add(-time.Hour)}
	if _, err := s.Authenticate("expired"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expired session accepted: %v", err)
	}
	if _, found := s.sessions["expired"]; found {
		t.Fatal("expired session retained")
	}
}
