import React, { useState, useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AlertCircle, ArrowRight, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { useAuth } from "../contexts/AuthContext";
import { useAppContext } from "../contexts/AppContext";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Brand } from "../components/Brand";

type AuthField = "username" | "password" | "confirmPassword";

export function AuthPage() {
  const { user, login, register, error: authError, clearError } = useAuth();
  const { addToast } = useAppContext();
  const navigate = useNavigate();
  const location = useLocation();
  const requestedPath = location.state?.from;
  const returnTo = typeof requestedPath === "string" && requestedPath.startsWith("/") && !requestedPath.startsWith("//") && !requestedPath.startsWith("/auth")
    ? requestedPath : "/overview";

  useEffect(() => {
    if (user) {
      navigate(returnTo, { replace: true });
    }
  }, [user, navigate, returnTo]);

  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [issue, setIssue] = useState<{ field: AuthField; message: string } | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const fieldNote = (field: AuthField, hint?: string) => {
    if (issue?.field === field) {
      return <p id={`${field}-hint`} role="alert" className="text-sm leading-5 text-destructive">{issue.message}</p>;
    }
    return hint && mode === "register"
      ? <p id={`${field}-hint`} className="text-xs leading-5 text-content-muted">{hint}</p>
      : null;
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading) return;
    setIssue(null);
    clearError();

    const invalid = (field: AuthField, message: string) => {
      setIssue({ field, message });
      const input = e.currentTarget.elements.namedItem(field);
      if (input instanceof HTMLInputElement) input.focus();
    };
    if (!username.trim()) return invalid("username", "Введите логин.");
    if (mode === "register") {
      const name = username.trim();
      if (name.length < 3 || name.length > 32) return invalid("username", "Длина логина должна быть от 3 до 32 символов.");
      if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
        return invalid("username", "В логине допустимы только латинские буквы, цифры, точка, дефис и подчёркивание.");
      }
    }
    if (!password.trim()) return invalid("password", "Введите пароль.");
    if (mode === "register") {
      const passwordBytes = new TextEncoder().encode(password.trim()).length;
      if (passwordBytes < 6 || passwordBytes > 128) {
        return invalid("password", "Длина пароля должна быть от 6 до 128 байт.");
      }
      if (password !== confirmPassword) {
        return invalid("confirmPassword", "Пароли не совпадают.");
      }
    }

    setIsLoading(true);
    const ok = mode === "register"
      ? await register(username, password)
      : await login(username, password);
    setIsLoading(false);
    if (ok) {
      addToast({ type: "success", message: `Добро пожаловать, ${username.trim()}!` });
    }
  };

  return (
    <main className="flex min-h-dvh bg-layout px-4 py-6 text-content sm:py-8">
      <section className="mx-auto my-auto w-full min-w-0 max-w-[432px]" aria-labelledby="auth-heading">
        <header className="mb-6 flex justify-center sm:mb-8">
          <Brand />
        </header>
        <div className="surface p-4 min-[375px]:p-6 sm:p-8">
          <h1 id="auth-heading" className="page-title mb-2">{mode === "login" ? "Вход в видеотеку" : "Регистрация"}</h1>
          <p className="page-description mb-6">
            {mode === "login" ? "Войдите, чтобы продолжить просмотр." : "У каждого профиля своя история и закладки."}
          </p>
          <form onSubmit={handleSubmit} noValidate className="space-y-4" aria-busy={isLoading} aria-describedby={authError ? "auth-error" : undefined}
            onChange={event => {
              if (authError) clearError();
              if (!issue || !(event.target instanceof HTMLInputElement)) return;
              const field = event.target.name;
              if (field === issue.field || (issue.field === "confirmPassword" && field === "password")) setIssue(null);
            }}>
            <div className="space-y-2">
              <label className="block text-sm font-medium" htmlFor="username">Логин</label>
              <Input
                id="username"
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                placeholder="Введите логин"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                disabled={isLoading}
                aria-invalid={issue?.field === "username"}
                aria-describedby={mode === "register" || issue?.field === "username" ? "username-hint" : undefined}
              />
              {fieldNote("username", "От 3 до 32 символов. Латинские буквы, цифры, точка, дефис и подчёркивание.")}
            </div>

            <div className="space-y-2">
              <label className="block text-sm font-medium" htmlFor="password">Пароль</label>
              <div className="relative">
                <Input
                  id="password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                  required
                  placeholder="Введите пароль"
                  className="pr-12"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={isLoading}
                  aria-invalid={issue?.field === "password"}
                  aria-describedby={mode === "register" || issue?.field === "password" ? "password-hint" : undefined}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  disabled={isLoading}
                  aria-label={showPassword ? "Скрыть пароль" : "Показать пароль"}
                  aria-pressed={showPassword}
                  className="icon-control absolute inset-y-0 right-0"
                >
                  {showPassword ? <EyeOff aria-hidden="true" className="h-4 w-4" /> : <Eye aria-hidden="true" className="h-4 w-4" />}
                </button>
              </div>
              {fieldNote("password", "От 6 до 128 байт. Буква кириллицы занимает два байта.")}
            </div>

            {mode === "register" && (
              <div className="space-y-2">
                <label className="block text-sm font-medium" htmlFor="confirmPassword">Повторите пароль</label>
                <Input
                  id="confirmPassword"
                  name="confirmPassword"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  required
                  placeholder="Повторите пароль"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={isLoading}
                  aria-invalid={issue?.field === "confirmPassword"}
                  aria-describedby={issue?.field === "confirmPassword" ? "confirmPassword-hint" : undefined}
                />
                {fieldNote("confirmPassword")}
              </div>
            )}

            {authError && (
              <div id="auth-error" role="alert" className="flex items-start gap-2 text-sm leading-5 text-destructive">
                <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span>{authError}</span>
              </div>
            )}
            <div className="pt-2">
              <Button type="submit" className="w-full" disabled={isLoading}>
                {isLoading ? <><LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" />{mode === "login" ? "Входим…" : "Создаём профиль…"}</> : <>{mode === "login" ? "Войти" : "Создать профиль"}<ArrowRight aria-hidden="true" className="h-4 w-4" /></>}
              </Button>
              <span className="sr-only" role="status">{isLoading ? "Проверяем данные…" : ""}</span>
            </div>

            <p className="flex flex-wrap items-center justify-center gap-x-1 text-center text-sm leading-5 text-content-muted">
              {mode === "login" ? "Нет профиля?" : "Уже есть профиль?"}
              <button
                type="button"
                className="focus-ring min-h-11 rounded-lg font-semibold text-brand underline-offset-4 hover:underline disabled:opacity-50"
                onClick={() => {
                  setMode(mode === "login" ? "register" : "login");
                  setIssue(null);
                  setConfirmPassword("");
                  setShowPassword(false);
                  clearError();
                }}
                disabled={isLoading}
              >
                {mode === "login" ? "Зарегистрироваться" : "Войти"}
              </button>
            </p>
          </form>
        </div>
      </section>
    </main>
  );
}
