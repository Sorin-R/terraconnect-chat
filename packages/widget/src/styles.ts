export interface Palette {
  primary: string;
  /** The brand colour as text on the panel: darkened (light theme) until it reads at 4.5:1. */
  link: string;
  onPrimary: string;
  panel: string;
  msgs: string;
  them: string;
  themText: string;
  text: string;
  muted: string;
  border: string;
  head: string;
  headText: string;
  input: string;
}

/** Black or white, whichever reads better on the given colour. */
export function contrastText(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  return lum > 0.4 ? "#050517" : "#ffffff";
}

const lin = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
const rgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
};
const relLum = ([r, g, b]: readonly number[]) => 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
const ratio = (a: readonly number[], b: readonly number[]) => {
  const [x, y] = [relLum(a), relLum(b)].sort((m, n) => n - m);
  return (x! + 0.05) / (y! + 0.05);
};

/** Darkens (or lightens) a colour step by step until it reads at 4.5:1 on the background. */
export function readableOn(hex: string, bg: string): string {
  let c = [...rgb(hex)];
  const back = rgb(bg);
  const toward = relLum(back) > 0.5 ? 0 : 255;
  for (let i = 0; i < 20 && ratio(c, back) < 4.5; i++) c = c.map((v) => Math.round(v + (toward - v) * 0.12));
  return `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export function palette(primary: string, theme: "light" | "dark"): Palette {
  const onPrimary = contrastText(primary);
  const link = readableOn(primary, theme === "dark" ? "#020a22" : "#ffffff");
  return theme === "dark"
    ? { primary, link, onPrimary, panel: "#020a22", msgs: "#050517", them: "#101b4a", themText: "#fbfaff", text: "#fbfaff", muted: "#cbd2df",
        border: "rgba(118,120,237,.45)", head: "#101b4a", headText: "#fbfaff", input: "#050517" }
    : { primary, link, onPrimary, panel: "#ffffff", msgs: "#f5f6f8", them: "#ffffff", themText: "#1a1f2b", text: "#1a1f2b", muted: "#6b7280",
        border: "#e5e7eb", head: primary, headText: onPrimary, input: "#ffffff" };
}

export const css = (p: Palette, left: boolean) => `
:host { all: initial; }
* { box-sizing: border-box; font-family: Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
button { font: inherit; }
.launcher { position: fixed; bottom: 20px; ${left ? "left" : "right"}: 20px; width: 60px; height: 60px; border-radius: 50%; border: none;
  background: ${p.primary}; color: ${p.onPrimary}; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center; z-index: 2147483000; }
.launcher svg { width: 28px; height: 28px; }
.badge { position: absolute; top: -2px; right: -2px; min-width: 20px; height: 20px; border-radius: 10px; background: #e53935; color: #fff; font-size: 12px;
  display: none; align-items: center; justify-content: center; padding: 0 5px; }
.panel { position: fixed; bottom: 92px; ${left ? "left" : "right"}: 20px; width: 370px; max-width: calc(100vw - 24px); height: 560px; max-height: calc(100vh - 120px);
  background: ${p.panel}; color: ${p.text}; border: 1px solid ${p.border}; border-radius: 16px; box-shadow: 0 12px 40px rgba(0,0,0,.45);
  display: none; flex-direction: column; overflow: hidden; z-index: 2147483000; }
.panel.open { display: flex; }
@media (max-width: 480px) { .panel { inset: 0; width: 100%; max-width: 100%; height: 100%; max-height: 100%; border-radius: 0; bottom: 0; border: none; } }
.head { background: ${p.head}; color: ${p.headText}; padding: 12px 10px 12px 16px; display: flex; align-items: center; gap: 4px; border-bottom: 1px solid ${p.border}; position: relative; }
.head .title { font-weight: 600; font-size: 16px; }
.head .sub { font-size: 12px; opacity: .8; }
.icon { background: transparent; border: none; color: inherit; cursor: pointer; width: 34px; height: 34px; border-radius: 8px; display: flex; align-items: center; justify-content: center; }
.icon:hover, .icon:focus-visible { background: rgba(127,127,127,.2); outline: none; }
.icon svg { width: 20px; height: 20px; }
.menu { position: absolute; top: 52px; right: 10px; background: ${p.panel}; color: ${p.text}; border: 1px solid ${p.border}; border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0,0,0,.35); padding: 6px; display: none; flex-direction: column; min-width: 190px; z-index: 2; }
.menu.open { display: flex; }
.menu button { background: none; border: none; color: inherit; text-align: left; padding: 9px 10px; border-radius: 6px; cursor: pointer; font-size: 14px; }
.menu button:hover, .menu button:focus-visible { background: rgba(127,127,127,.18); outline: none; }
.menu button.danger { color: #ff6b6b; }
.menu .src { color: inherit; opacity: .65; font-size: 12px; padding: 8px 10px 4px; margin-top: 4px; border-top: 1px solid ${p.border}; text-decoration: none; }
.menu .src:hover { opacity: 1; text-decoration: underline; }
.confirm { display: none; padding: 12px 14px; border-bottom: 1px solid ${p.border}; background: ${p.panel}; font-size: 14px; gap: 8px; flex-wrap: wrap; align-items: center; }
.confirm.open { display: flex; }
.confirm span { flex: 1 1 100%; }
.btn { border-radius: 999px; padding: 8px 14px; font-size: 13px; font-weight: 600; cursor: pointer; border: 1px solid ${p.primary}; background: ${p.primary}; color: ${p.onPrimary}; }
.btn.ghost { background: transparent; color: ${p.text}; border-color: ${p.border}; }
.msgs { flex: 1; overflow-y: auto; padding: 14px; background: ${p.msgs}; display: flex; flex-direction: column; gap: 8px; }
.b { max-width: 82%; padding: 9px 12px; border-radius: 14px; font-size: 14px; line-height: 1.45; color: ${p.themText}; word-wrap: break-word; }
.b a { color: inherit; text-decoration: underline; }
.b.them { background: ${p.them}; align-self: flex-start; border-bottom-left-radius: 4px; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
.b.me { background: ${p.primary}; color: ${p.onPrimary}; align-self: flex-end; border-bottom-right-radius: 4px; }
.b.sys { align-self: center; background: transparent; color: ${p.muted}; font-size: 12px; text-align: center; }
.card { align-self: stretch; background: ${p.them}; color: ${p.themText}; border: 1px solid ${p.border}; border-radius: 12px; padding: 12px; font-size: 13px; box-shadow: 0 1px 2px rgba(0,0,0,.08); }
.card h4 { margin: 0 0 8px; font-size: 14px; }
.card dl { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; }
.card dt { color: ${p.muted}; }
.card dd { margin: 0; white-space: pre-wrap; word-break: break-word; }
.card .actions { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
.card .small { font-size: 11px; color: ${p.muted}; margin-top: 8px; }
.card .state { margin-top: 10px; font-weight: 600; }
.card.closed { opacity: .65; }
.who { font-size: 11px; color: ${p.muted}; margin: 2px 4px; }
.meta { font-size: 10px; opacity: .7; margin-top: 3px; text-align: right; }
.typing { align-self: flex-start; font-size: 12px; color: ${p.muted}; padding: 2px 14px; background: ${p.msgs}; }
.foot { border-top: 1px solid ${p.border}; padding: 10px; display: flex; gap: 8px; align-items: flex-end; background: ${p.panel}; }
.foot textarea { flex: 1; resize: none; border: 1px solid ${p.border}; border-radius: 10px; padding: 9px 10px; font-size: 14px; max-height: 120px; min-height: 40px;
  outline: none; color: ${p.text}; background: ${p.input}; }
.foot textarea::placeholder { color: ${p.muted}; }
.foot textarea:focus { border-color: ${p.primary}; }
.send { background: ${p.primary}; color: ${p.onPrimary}; border: none; border-radius: 10px; width: 40px; height: 40px; cursor: pointer; display: flex; align-items: center; justify-content: center; }
.send:disabled { opacity: .45; cursor: default; }
.ended { display: none; flex-direction: column; align-items: center; gap: 10px; padding: 14px; border-top: 1px solid ${p.border}; background: ${p.panel}; text-align: center; font-size: 13px; color: ${p.muted}; }
.ended.open { display: flex; }
.rate { display: flex; align-items: center; gap: 6px; }
.rate[hidden], .rated[hidden] { display: none; }
.rate-btn { background: transparent; border: 1px solid ${p.border}; border-radius: 999px; padding: 4px 10px; font-size: 16px; cursor: pointer; line-height: 1.2; }
.rate-btn:hover { border-color: ${p.primary}; }
.human { font-size: 12px; border: none; color: ${p.link}; cursor: pointer; padding: 6px 14px 8px; text-align: left; background: ${p.panel}; }
.note { font-size: 10px; color: ${p.muted}; text-align: center; padding: 0 0 8px; background: ${p.panel}; }
[hidden] { display: none !important; }
`;
