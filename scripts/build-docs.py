#!/usr/bin/env python3
"""Builds docs/install.html from INSTALL.md, adding the screenshots.

Run from the repo root:  pip install markdown && python3 scripts/build-docs.py
"""
import re, html as htmllib, pathlib, markdown

ROOT = pathlib.Path(__file__).resolve().parent.parent
md = (ROOT / "INSTALL.md").read_text(encoding="utf-8")

# Python-Markdown can't nest fenced code in lists, so lift code blocks out first.
CODE = []
def lift(m):
    indent, lang, body = m.group(1), m.group(2), m.group(3)
    body = "\n".join(l[len(indent):] if l.startswith(indent) else l for l in body.split("\n"))
    CODE.append(f'<pre><code class="language-{lang or "text"}">{htmllib.escape(body)}</code></pre>')
    return f"{indent}@@CODE:{len(CODE) - 1}@@"
md = re.sub(r"^([ \t]*)```(\w*)\n(.*?)\n[ \t]*```[ \t]*$", lift, md, flags=re.S | re.M)

# (text that starts a line in INSTALL.md, indent, image, caption)
SHOTS = [
    ("3. Select **Create workspace**.", "", "setup-owner", "The welcome screen. The setup code comes from the installer."),
    ("4. Under **Chat appearance**", "   ", "websites", "Websites: allowed domains, the install code and the chat's look."),
    ("> **Website has a Content Security Policy?**", "", "widget-chat", "The chat on a website, answered by the AI assistant."),
    ("1. **Providers**", "   ", "ai-providers", "Add a provider, paste its key and press Test."),
    ("2. **AI settings**", "   ", "ai-settings", "Turn the AI on for a website and pick the model."),
    ("3. **Knowledge**", "   ", "ai-knowledge", "Teach it from your sitemap, pages, text and Q&As."),
    ("4. **Skill**", "   ", "ai-skill", "The skill: how the assistant talks and when it calls a person."),
    ("6. **Test chat**", "   ", "ai-test-chat", "Test chat: try the assistant before visitors do."),
    ("When the AI can't help", "", "inbox-handover", "A chat handed to the team, with the AI's summary at the top."),
    ("- **Agent**: answers chats.", "", "team", "The Team page."),
    ("- Owners can open **Backups**", "   ", "backups", "Backups: back up now, download or delete."),
]
# Shown after the Forms list (before "6. **Test chat**").
FORMS = ("6. **Test chat**", [("ai-forms", "Forms: the ready-made quote request."),
                             ("ai-forms-edit", "Editing a form: questions, choices and how you receive requests."),
                             ("widget-quote-card", "What the visitor sees: a summary with Send request and Edit.")])
ANALYTICS = ("**Analytics** (in the console menu)", "analytics", "Analytics for the last 30 days (demo data).")

def token(name):
    return f"@@IMG:{name}@@"

lines = md.split("\n")
out = []
pending = None  # (indent, names) to add after the current block
def flush():
    global pending
    if pending:
        indent, names = pending
        for n in names:
            out.extend(["", indent + token(n)])
        out.append("")
        pending = None

for line in lines:
    stripped = line.strip()
    if line.startswith(FORMS[0]):
        flush()
        for n, _ in FORMS[1]:
            out.extend(["", "   " + token(n)])
        out.append("")
    # a new block starts: emit images waiting for the previous block
    if pending and (stripped == "" or re.match(r"^\s*(\d+\.|-) ", line)) and not line.startswith(pending[0] + " ") :
        flush()
    out.append(line)
    for start, indent, name, _ in SHOTS:
        if stripped.startswith(start.strip()):
            pending = (indent, [name])
    if line.startswith(ANALYTICS[0]):
        pending = ("", [ANALYTICS[1]])
flush()
md2 = "\n".join(out)

html = markdown.markdown(md2, extensions=["tables", "fenced_code", "toc", "sane_lists"], tab_length=3)

captions = {n: c for _, _, n, c in SHOTS}
captions.update({n: c for n, c in FORMS[1]})
captions[ANALYTICS[1]] = ANALYTICS[2]
def fig(m):
    n = m.group(1)
    return (f'<figure><a href="images/{n}.webp"><img src="images/{n}.webp" alt="{captions[n]}" loading="lazy"></a>'
            f'<figcaption>{captions[n]}</figcaption></figure>')
html = re.sub(r"<p>@@CODE:(\d+)@@</p>", lambda m: CODE[int(m.group(1))], html)
html = re.sub(r"@@CODE:(\d+)@@", lambda m: CODE[int(m.group(1))], html)
if "@@CODE" in html or "```" in html:
    raise SystemExit("code block not converted")
html = re.sub(r"<p>@@IMG:([\w-]+)@@</p>", fig, html)
html = re.sub(r"@@IMG:([\w-]+)@@", fig, html)
missing = [n for n in captions if f"images/{n}.webp" not in html]
if missing:
    raise SystemExit(f"screenshots not placed: {missing}")

# Title and intro go in the header; drop them from the body.
html = re.sub(r"^<h1[^>]*>.*?</h1>\s*", "", html, flags=re.S)
tpl = (ROOT / "docs" / "_template.html").read_text(encoding="utf-8")
page = tpl.replace("{{title}}", "Install guide").replace("{{body}}", html)
(ROOT / "docs" / "install.html").write_text(page, encoding="utf-8")
print("docs/install.html written")
