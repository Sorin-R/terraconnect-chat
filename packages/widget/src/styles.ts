export const css = (color: string, left: boolean) => `
:host { all: initial; }
* { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.launcher { position: fixed; bottom: 20px; ${left ? "left" : "right"}: 20px; width: 60px; height: 60px; border-radius: 50%; border: none;
  background: ${color}; color: #fff; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.22); display: flex; align-items: center; justify-content: center; z-index: 2147483000; }
.launcher svg { width: 28px; height: 28px; }
.badge { position: absolute; top: -2px; right: -2px; min-width: 20px; height: 20px; border-radius: 10px; background: #e53935; color: #fff; font-size: 12px;
  display: none; align-items: center; justify-content: center; padding: 0 5px; }
.panel { position: fixed; bottom: 92px; ${left ? "left" : "right"}: 20px; width: 370px; max-width: calc(100vw - 24px); height: 560px; max-height: calc(100vh - 120px);
  background: #fff; border-radius: 16px; box-shadow: 0 12px 40px rgba(0,0,0,.25); display: none; flex-direction: column; overflow: hidden; z-index: 2147483000; }
.panel.open { display: flex; }
@media (max-width: 480px) { .panel { inset: 0; width: 100%; max-width: 100%; height: 100%; max-height: 100%; border-radius: 0; bottom: 0; } }
.head { background: ${color}; color: #fff; padding: 14px 16px; display: flex; align-items: center; gap: 10px; }
.head .title { font-weight: 600; font-size: 16px; flex: 1; }
.head .sub { font-size: 12px; opacity: .85; }
.head button { background: transparent; border: none; color: #fff; cursor: pointer; font-size: 22px; line-height: 1; padding: 4px; }
.msgs { flex: 1; overflow-y: auto; padding: 14px; background: #f5f6f8; display: flex; flex-direction: column; gap: 8px; }
.b { max-width: 82%; padding: 9px 12px; border-radius: 14px; font-size: 14px; line-height: 1.45; color: #1a1f2b; word-wrap: break-word; }
.b a { color: inherit; text-decoration: underline; }
.b.them { background: #fff; align-self: flex-start; border-bottom-left-radius: 4px; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
.b.me { background: ${color}; color: #fff; align-self: flex-end; border-bottom-right-radius: 4px; }
.b.sys { align-self: center; background: transparent; color: #6b7280; font-size: 12px; text-align: center; }
.who { font-size: 11px; color: #6b7280; margin: 2px 4px; }
.meta { font-size: 10px; opacity: .7; margin-top: 3px; text-align: right; }
.typing { align-self: flex-start; font-size: 12px; color: #6b7280; padding: 2px 6px; }
.foot { border-top: 1px solid #e5e7eb; padding: 10px; display: flex; gap: 8px; align-items: flex-end; background: #fff; }
.foot textarea { flex: 1; resize: none; border: 1px solid #d1d5db; border-radius: 10px; padding: 9px 10px; font-size: 14px; max-height: 120px; min-height: 40px; outline: none; color: #1a1f2b; }
.foot textarea:focus { border-color: ${color}; }
.send { background: ${color}; color: #fff; border: none; border-radius: 10px; width: 40px; height: 40px; cursor: pointer; display: flex; align-items: center; justify-content: center; }
.send:disabled { opacity: .45; cursor: default; }
.human { font-size: 12px; background: none; border: none; color: ${color}; cursor: pointer; padding: 0 14px 8px; text-align: left; background: #fff; }
.note { font-size: 10px; color: #9ca3af; text-align: center; padding: 0 0 8px; background: #fff; }
`;
