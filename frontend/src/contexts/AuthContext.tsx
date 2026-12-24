import React, { createContext, useContext, useEffect, useState } from "react";

export type Userinfo = {
  id: string;
  username: string;
};

interface AuthContextType {
  user: Userinfo | null;
  isLoading: boolean;
  login: (username: string, password: string) => Promise<boolean>;
  register: (username: string, password: string) => Promise<boolean>;
  logout: () => Promise<void>;
  error: string;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

async function readJsonSafe(res: Response) {
  try { return await res.json(); } catch { return null; }
}

function authFailure(status: number) {
  switch (status) {
    case 400: return "Проверьте формат логина и пароля.";
    case 401: return "Неверный логин или пароль.";
    case 409: return "Этот логин уже занят.";
    case 429: return "Слишком много попыток. Попробуйте позже.";
    default: return "Сервис входа недоступен. Повторите попытку.";
  }
}

export function normalizeUser(value: unknown): Userinfo | null {
  if (!value || typeof value !== "object" || !("id" in value) || !("username" in value)) return null;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.startsWith("guest_") || typeof value.username !== "string" || !value.username.trim()) return null;
  return {
    id: value.id,
    username: value.username,
  };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<Userinfo | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      try {
        const res = await fetch("/api/auth/me", { credentials: "include" });
        if (!res.ok) return;
        const data = await readJsonSafe(res);
        if (!cancelled) setUser(normalizeUser(data?.user));
      } catch {
        if (!cancelled) setUser(null);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    void bootstrap();
    return () => { cancelled = true; };
  }, []);

  const submitCredentials = async (endpoint: string, username: string, password: string) => {
    setError("");
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: username.trim(), password: password.trim() }),
      });
      if (!res.ok) {
        setError(authFailure(res.status));
        return false;
      }
      const data = await readJsonSafe(res);
      const nextUser = normalizeUser(data?.user);
      if (!nextUser) {
        setError("Сервер не вернул данные профиля.");
        return false;
      }
      setUser(nextUser);
      return true;
    } catch {
      setError("Не удалось связаться с сервером. Повторите попытку.");
      return false;
    }
  };

  const login = (username: string, password: string) => submitCredentials("/api/auth/login", username, password);
  const register = (username: string, password: string) => submitCredentials("/api/auth/register", username, password);

  const logout = async () => {
    try { await fetch("/api/auth/logout", { method: "POST", credentials: "include" }); } catch {}
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, isLoading, login, register, logout, error, clearError: () => setError("") }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) throw new Error("useAuth must be used within AuthProvider");
  return context;
}
