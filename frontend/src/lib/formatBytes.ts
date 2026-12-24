const units = ["Б", "КБ", "МБ", "ГБ", "ТБ", "ПБ"];
const decimal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });

export function formatBytes(bytes = 0) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 Б";
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
  const value = bytes / 1024 ** exponent;
  const formatter = exponent > 0 && value < 10 ? decimal : whole;
  return `${formatter.format(value)} ${units[exponent]}`;
}
