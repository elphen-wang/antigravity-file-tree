import katex from "katex";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const PY_KEYWORDS =
  /\b(False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|match|case)\b/g;

const PY_BUILTINS =
  /\b(abs|all|any|bin|bool|bytearray|bytes|callable|chr|classmethod|complex|dict|dir|divmod|enumerate|eval|exec|filter|float|format|frozenset|getattr|globals|hasattr|hash|help|hex|id|input|int|isinstance|issubclass|iter|len|list|locals|map|max|min|next|object|oct|open|ord|pow|print|property|range|repr|reversed|round|self|cls|set|setattr|slice|sorted|staticmethod|str|sum|super|tuple|type|vars|zip|Exception|ValueError|TypeError|KeyError|IndexError|RuntimeError|OSError|FileNotFoundError)\b/g;

const JS_KEYWORDS =
  /\b(async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|from|function|if|implements|import|in|instanceof|interface|let|new|null|of|package|private|protected|public|readonly|return|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|with|yield)\b/g;

const JS_BUILTINS =
  /\b(Array|Boolean|console|Date|document|Error|JSON|Map|Math|Number|Object|Promise|RegExp|Set|String|Symbol|window|globalThis|setTimeout|clearTimeout|fetch|parseInt|parseFloat)\b/g;

const C_LIKE_KEYWORDS =
  /\b(auto|bool|break|case|char|class|const|continue|default|defer|do|double|else|enum|extern|false|float|fn|for|func|go|goto|if|impl|import|int|interface|let|long|loop|map|match|mod|mut|namespace|new|nil|null|nullptr|package|pub|range|return|select|short|signed|sizeof|static|struct|switch|template|this|true|type|typedef|typename|unsigned|use|using|var|virtual|void|volatile|where|while)\b/g;

const SH_KEYWORDS =
  /\b(if|then|else|elif|fi|for|in|do|done|while|until|case|esac|function|return|local|export|unset|readonly|shift|exit|echo|printf|cd|pwd|true|false)\b/g;

const SQL_KEYWORDS =
  /\b(SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|ON|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|VIEW|DROP|ALTER|ADD|AS|AND|OR|NOT|NULL|IS|IN|EXISTS|DISTINCT|CASE|WHEN|THEN|ELSE|END|UNION|ALL|ASC|DESC|PRIMARY|KEY|FOREIGN|REFERENCES)\b/gi;

function applyTokenRegex(
  escapedLine: string,
  pattern: RegExp,
  cls: string
): string {
  return escapedLine.replace(
    /(<span[^>]*>.*?<\/span>)|([^<]+)/g,
    (_m, spanTag: string | undefined, textPart: string | undefined) => {
      if (spanTag) return spanTag;
      if (!textPart) return "";
      return textPart.replace(pattern, (tok) => `<span class="${cls}">${tok}</span>`);
    }
  );
}

export function highlightCodeLine(rawLine: string, language?: string): string {
  if (!rawLine) return " ";
  const lang = (language || "text").toLowerCase();
  let html = escapeHtml(rawLine);

  if (lang === "text" || lang === "txt") return html;

  if (lang === "json") {
    html = applyTokenRegex(html, /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)(?=\s*:)/g, "hl-key");
    html = applyTokenRegex(html, /&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;/g, "hl-str");
    html = applyTokenRegex(html, /\b(true|false|null)\b/g, "hl-kw");
    html = applyTokenRegex(html, /\b-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g, "hl-num");
    return html;
  }

  if (lang === "yaml" || lang === "toml" || lang === "ini" || lang === "dotenv") {
    html = applyTokenRegex(html, /(?<!&)(#.*)$/g, "hl-com");
    html = applyTokenRegex(html, /^(\s*[\w.-]+)(?=\s*[:=])/g, "hl-key");
    html = applyTokenRegex(html, /(&quot;[^&]*?&quot;|&#39;[^&]*?&#39;)/g, "hl-str");
    html = applyTokenRegex(html, /\b(true|false|null|yes|no)\b/gi, "hl-kw");
    html = applyTokenRegex(html, /\b-?\d+(?:\.\d+)?\b/g, "hl-num");
    return html;
  }

  // IPython magics / shell lines in Python
  if (lang === "python") {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("%") || (trimmed.startsWith("!") && !trimmed.startsWith("!="))) {
      return `<span class="hl-magic">${html}</span>`;
    }
  }

  // Strings first (so '#' inside strings isn't misread as comment)
  html = applyTokenRegex(
    html,
    /(?:\b[rRuUbBfF]{1,2})?(?:&quot;&quot;&quot;.*?&quot;&quot;&quot;|&#39;&#39;&#39;.*?&#39;&#39;&#39;|&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;|&#39;(?:\\.|[^&]|&(?!#39;))*?&#39;|`[^`]*`)/g,
    "hl-str"
  );

  // Comments
  if (lang === "python" || lang === "bash" || lang === "ruby") {
    html = applyTokenRegex(html, /(?<!&)(#.*)$/g, "hl-com");
  } else if (lang === "sql") {
    html = applyTokenRegex(html, /(--.*)$/g, "hl-com");
  } else if (
    ["typescript", "tsx", "javascript", "jsx", "go", "rust", "java", "kotlin", "c", "cpp", "csharp", "swift", "css", "scss"].includes(lang)
  ) {
    html = applyTokenRegex(html, /(\/\/.*)$/g, "hl-com");
  }

  // Decorators
  if (lang === "python" || lang === "typescript" || lang === "tsx") {
    html = applyTokenRegex(html, /@[A-Za-z_][\w.]*/g, "hl-dec");
  }

  // Keywords & builtins
  if (lang === "python") {
    html = applyTokenRegex(html, PY_KEYWORDS, "hl-kw");
    html = applyTokenRegex(html, PY_BUILTINS, "hl-builtin");
  } else if (["typescript", "tsx", "javascript", "jsx", "vue", "svelte"].includes(lang)) {
    html = applyTokenRegex(html, JS_KEYWORDS, "hl-kw");
    html = applyTokenRegex(html, JS_BUILTINS, "hl-builtin");
  } else if (lang === "bash") {
    html = applyTokenRegex(html, SH_KEYWORDS, "hl-kw");
  } else if (lang === "sql") {
    html = applyTokenRegex(html, SQL_KEYWORDS, "hl-kw");
  } else if (["go", "rust", "java", "kotlin", "c", "cpp", "csharp", "swift"].includes(lang)) {
    html = applyTokenRegex(html, C_LIKE_KEYWORDS, "hl-kw");
  }

  // Function names & calls
  if (["python", "typescript", "tsx", "javascript", "jsx", "go", "rust", "java", "c", "cpp"].includes(lang)) {
    html = applyTokenRegex(html, /\b([A-Za-z_]\w*)(?=\s*\()/g, "hl-fn");
  }

  // Numbers including scientific notation (skip numeric HTML entities like &#39;)
  html = applyTokenRegex(html, /\b0x[0-9a-fA-F]+\b|(?<!&#)\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g, "hl-num");

  return html;
}

export function highlightCodeBlock(code: string, language = "python"): string {
  const lines = code.split("\n");
  return lines.map((line) => highlightCodeLine(line, language)).join("\n");
}

export function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

const ANSI_COLORS: Record<number, string> = {
  30: "#6b7280",
  31: "#f87171",
  32: "#4ade80",
  33: "#facc15",
  34: "#60a5fa",
  35: "#c084fc",
  36: "#22d3ee",
  37: "#e5e7eb",
  90: "#9ca3af",
  91: "#fca5a5",
  92: "#86efac",
  93: "#fde047",
  94: "#93c5fd",
  95: "#d8b4fe",
  96: "#67e8f9",
};

export function renderAnsiSafe(raw: string): string {
  const parts = raw.split(/(\x1b\[[0-9;]*m)/g);
  let openSpan = false;
  let out = "";
  for (const part of parts) {
    const m = part.match(/^\x1b\[([0-9;]*)m$/);
    if (!m) {
      out += escapeHtml(stripAnsi(part));
      continue;
    }
    const codes = m[1] ? m[1].split(";").map(Number) : [0];
    if (codes.includes(0)) {
      if (openSpan) {
        out += "</span>";
        openSpan = false;
      }
      continue;
    }
    let color = "";
    let bold = false;
    for (const c of codes) {
      if (c === 1) bold = true;
      if (ANSI_COLORS[c]) color = ANSI_COLORS[c];
    }
    if (color || bold) {
      if (openSpan) out += "</span>";
      const styles: string[] = [];
      if (color) styles.push(`color:${color}`);
      if (bold) styles.push("font-weight:600");
      out += `<span style="${styles.join(";")}">`;
      openSpan = true;
    }
  }
  if (openSpan) out += "</span>";
  return out;
}

const KATEX_MACROS: Record<string, string> = {
  "\\bm": "\\boldsymbol{#1}",
  "\\dd": "\\mathrm{d}",
  "\\dif": "\\mathrm{d}",
  "\\abs": "\\left|#1\\right|",
  "\\norm": "\\left\\|#1\\right\\|",
  "\\bra": "\\left\\langle#1\\right|",
  "\\ket": "\\left|#1\\right\\rangle",
  "\\braket": "\\left\\langle#1\\right\\rangle",
  "\\Tr": "\\operatorname{Tr}",
  "\\tr": "\\operatorname{tr}",
};

function renderLatexMath(rawTex: string, displayMode: boolean): string {
  const tex = rawTex.trim();
  if (!tex) return "";
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      macros: { ...KATEX_MACROS },
    });
  } catch {
    return `<code>${escapeHtml(tex)}</code>`;
  }
}

function renderInlineMarkdown(raw: string): string {
  const tokens: string[] = [];
  const stash = (html: string) => {
    const id = tokens.length;
    tokens.push(html);
    return `\x00TOK${id}\x00`;
  };

  // 1. Protect inline code first so `$` inside code spans is untouched
  let s = raw.replace(/`([^`]+)`/g, (_m, code: string) => stash(`<code>${escapeHtml(code)}</code>`));

  // 2. Protect escaped literal \$ so prices like \$100 don't open math
  s = s.replace(/\\\$/g, () => stash("$"));

  // 3. Inline display math $$...$$ inside a single line
  s = s.replace(/\$\$([^$\n]+?)\$\$/g, (_m, tex: string) =>
    stash(`<span class="math-inline-display">${renderLatexMath(tex, true)}</span>`)
  );

  // 4. LaTeX inline \( ... \) and display \[ ... \]
  s = s.replace(/\\\[([^\n]+?)\\\]/g, (_m, tex: string) =>
    stash(`<span class="math-inline-display">${renderLatexMath(tex, true)}</span>`)
  );
  s = s.replace(/\\\(([^\n]+?)\\\)/g, (_m, tex: string) =>
    stash(`<span class="math-inline">${renderLatexMath(tex, false)}</span>`)
  );

  // 5. Standard inline $...$ (avoid matching spaces right after opening $ or before closing $)
  s = s.replace(/\$(?!\s)([^$\n]*?[^\s$\\])\$/g, (_m, tex: string) =>
    stash(`<span class="math-inline">${renderLatexMath(tex, false)}</span>`)
  );
  // Single-character inline math like $j$, $t$, $0$, $\mu$
  s = s.replace(/\$([^\s$\\])\$/g, (_m, tex: string) =>
    stash(`<span class="math-inline">${renderLatexMath(tex, false)}</span>`)
  );

  s = escapeHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      '<span class="md-link" title="$2">$1</span>'
    );

  return s.replace(/\x00TOK(\d+)\x00/g, (_m, idx: string) => tokens[Number(idx)] || "");
}

export function renderMarkdownSafe(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeBuf: string[] = [];
  let inMath: "$$" | "\\[" | null = null;
  let mathBuf: string[] = [];
  let listType: "ul" | "ol" | null = null;
  let tableRows: string[][] = [];

  const flushList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const [head, ...rest] = tableRows;
    const isSep = (row: string[]) => row.every((c) => /^:?-{2,}:?$/.test(c.trim()));
    const bodyRows = rest.length > 0 && isSep(rest[0]) ? rest.slice(1) : rest;
    const thead = `<thead><tr>${head.map((c) => `<th>${renderInlineMarkdown(c.trim())}</th>`).join("")}</tr></thead>`;
    const tbody = bodyRows.length
      ? `<tbody>${bodyRows
          .map((r) => `<tr>${r.map((c) => `<td>${renderInlineMarkdown(c.trim())}</td>`).join("")}</tr>`)
          .join("")}</tbody>`
      : "";
    out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
    tableRows = [];
  };

  for (const raw of lines) {
    const trimmed = raw.trim();

    if (trimmed.startsWith("```")) {
      flushList();
      flushTable();
      if (!inCode) {
        inCode = true;
        codeLang = trimmed.slice(3).trim() || "python";
        codeBuf = [];
      } else {
        const body = codeBuf.map((l) => highlightCodeLine(l, codeLang)).join("\n");
        out.push(`<pre class="md-pre"><code>${body}</code></pre>`);
        inCode = false;
        codeLang = "";
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(raw);
      continue;
    }

    if (!inMath && trimmed.startsWith("$$")) {
      flushList();
      flushTable();
      if (trimmed.endsWith("$$") && trimmed.length > 4) {
        out.push(`<div class="math-block">${renderLatexMath(trimmed.slice(2, -2), true)}</div>`);
        continue;
      }
      inMath = "$$";
      mathBuf = trimmed.length > 2 ? [trimmed.slice(2)] : [];
      continue;
    }
    if (!inMath && trimmed.startsWith("\\[")) {
      flushList();
      flushTable();
      if (trimmed.endsWith("\\]") && trimmed.length > 4) {
        out.push(`<div class="math-block">${renderLatexMath(trimmed.slice(2, -2), true)}</div>`);
        continue;
      }
      inMath = "\\[";
      mathBuf = trimmed.length > 2 ? [trimmed.slice(2)] : [];
      continue;
    }
    if (inMath) {
      const closeTok = inMath === "$$" ? "$$" : "\\]";
      if (trimmed === closeTok) {
        out.push(`<div class="math-block">${renderLatexMath(mathBuf.join("\n"), true)}</div>`);
        inMath = null;
        mathBuf = [];
        continue;
      }
      if (trimmed.endsWith(closeTok)) {
        mathBuf.push(trimmed.slice(0, -closeTok.length));
        out.push(`<div class="math-block">${renderLatexMath(mathBuf.join("\n"), true)}</div>`);
        inMath = null;
        mathBuf = [];
        continue;
      }
      mathBuf.push(raw);
      continue;
    }

    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2) {
      flushList();
      tableRows.push(trimmed.slice(1, -1).split("|"));
      continue;
    } else if (tableRows.length > 0) {
      flushTable();
    }

    if (!trimmed) {
      flushList();
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushList();
      out.push("<hr />");
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushList();
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${renderInlineMarkdown(heading[2])}</h${lvl}>`);
      continue;
    }

    const task = trimmed.match(/^[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (task) {
      if (listType !== "ul") {
        flushList();
        out.push('<ul class="md-task-list">');
        listType = "ul";
      }
      const checked = task[1].toLowerCase() === "x";
      out.push(
        `<li><span class="md-check ${checked ? "checked" : ""}">${checked ? "☑" : "☐"}</span> ${renderInlineMarkdown(
          task[2]
        )}</li>`
      );
      continue;
    }

    const bullet = trimmed.match(/^[-*+]\s+(.+)$/);
    if (bullet) {
      if (listType !== "ul") {
        flushList();
        out.push("<ul>");
        listType = "ul";
      }
      out.push(`<li>${renderInlineMarkdown(bullet[1])}</li>`);
      continue;
    }

    const ordered = trimmed.match(/^\d+\.\s+(.+)$/);
    if (ordered) {
      if (listType !== "ol") {
        flushList();
        out.push("<ol>");
        listType = "ol";
      }
      out.push(`<li>${renderInlineMarkdown(ordered[1])}</li>`);
      continue;
    }

    const quote = trimmed.match(/^>\s?(.*)$/);
    if (quote) {
      flushList();
      out.push(`<blockquote>${renderInlineMarkdown(quote[1])}</blockquote>`);
      continue;
    }

    flushList();
    out.push(`<p>${renderInlineMarkdown(trimmed)}</p>`);
  }

  flushList();
  flushTable();
  if (inMath && mathBuf.length > 0) {
    out.push(`<div class="math-block">${renderLatexMath(mathBuf.join("\n"), true)}</div>`);
  }
  if (inCode && codeBuf.length > 0) {
    const body = codeBuf.map((l) => highlightCodeLine(l, codeLang)).join("\n");
    out.push(`<pre class="md-pre"><code>${body}</code></pre>`);
  }
  return out.join("\n");
}

export function sanitizeRichHtml(rawHtml: string): string {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  doc.querySelectorAll("script, iframe, object, embed, link, meta, base, form").forEach((el) => el.remove());
  doc.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith("on") || val.startsWith("javascript:")) {
        el.removeAttribute(attr.name);
      }
    }
  });
  return doc.body.innerHTML;
}
