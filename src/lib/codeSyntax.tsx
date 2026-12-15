import React from 'react';

interface CodeToken {
  text: string;
  className: string;
}

const KEYWORD_SET = new Set([
  'import', 'export', 'from', 'default', 'const', 'let', 'var', 'function',
  'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
  'continue', 'try', 'catch', 'finally', 'throw', 'async', 'await', 'new',
  'class', 'extends', 'implements', 'interface', 'type', 'enum', 'namespace',
  'public', 'private', 'protected', 'readonly', 'static', 'as', 'in', 'of',
  'typeof', 'keyof', 'void', 'null', 'undefined', 'true', 'false', 'this',
  'super', 'yield',
]);

export function getFileExtension(filePath: string): string {
  const base = filePath.split('/').pop() || '';
  const idx = base.lastIndexOf('.');
  return idx >= 0 ? base.slice(idx + 1).toLowerCase() : '';
}

export function isJsonLikeExt(ext: string): boolean {
  return ext === 'json' || ext === 'webmanifest' || ext === 'jsonc';
}

export function isMarkupLikeExt(ext: string): boolean {
  return ext === 'html' || ext === 'htm' || ext === 'svg' || ext === 'xml';
}

export function isStyleLikeExt(ext: string): boolean {
  return ext === 'css' || ext === 'scss' || ext === 'less';
}

export function tokenizeCodeLine(line: string, ext: string): CodeToken[] {
  if (!line) return [{ text: ' ', className: 'text-slate-300' }];

  if (isJsonLikeExt(ext)) {
    return tokenizeJsonLine(line);
  }
  if (isMarkupLikeExt(ext)) {
    return tokenizeMarkupLine(line);
  }
  if (isStyleLikeExt(ext)) {
    return tokenizeCssLine(line);
  }
  if (ext === 'md' || ext === 'mdx') {
    return tokenizeMarkdownLine(line);
  }
  return tokenizeScriptLine(line);
}

function tokenizeJsonLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const regex = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],:])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index), className: 'text-slate-300' });
    }
    if (match[1]) {
      if (match[2]) {
        tokens.push({ text: match[1], className: 'text-[#9bb8ff]' });
        tokens.push({ text: match[2], className: 'text-slate-400' });
      } else {
        tokens.push({ text: match[1], className: 'text-[#e8a87c]' });
      }
    } else if (match[3]) {
      tokens.push({ text: match[3], className: 'text-[#c084fc]' });
    } else if (match[4]) {
      tokens.push({ text: match[4], className: 'text-[#86efac]' });
    } else if (match[5]) {
      tokens.push({ text: match[5], className: 'text-[#eab308]' });
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex), className: 'text-slate-300' });
  }
  return tokens;
}

function tokenizeMarkupLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const regex = /(<!--[\s\S]*?-->|<\/?[a-zA-Z0-9:-]+|\/?>|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b[a-zA-Z-]+(?==))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index), className: 'text-slate-200' });
    }
    const text = match[0];
    if (text.startsWith('<!--')) {
      tokens.push({ text, className: 'text-slate-500 italic' });
    } else if (text.startsWith('<') || text === '>' || text === '/>') {
      tokens.push({ text, className: 'text-[#60a5fa]' });
    } else if (text.startsWith('"') || text.startsWith("'")) {
      tokens.push({ text, className: 'text-[#e8a87c]' });
    } else {
      tokens.push({ text, className: 'text-[#9bb8ff]' });
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex), className: 'text-slate-200' });
  }
  return tokens;
}

function tokenizeCssLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const regex = /(\/\*[\s\S]*?\*\/|@[a-zA-Z-]+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|s|ms)?\b|[a-zA-Z-]+(?=\s*:)|[{};:])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index), className: 'text-slate-300' });
    }
    const text = match[0];
    if (text.startsWith('/*')) {
      tokens.push({ text, className: 'text-slate-500 italic' });
    } else if (text.startsWith('@')) {
      tokens.push({ text, className: 'text-[#c084fc]' });
    } else if (text.startsWith('"') || text.startsWith("'")) {
      tokens.push({ text, className: 'text-[#e8a87c]' });
    } else if (text.startsWith('#') || /^\d/.test(text)) {
      tokens.push({ text, className: 'text-[#86efac]' });
    } else if ('{};:'.includes(text)) {
      tokens.push({ text, className: 'text-[#eab308]' });
    } else {
      tokens.push({ text, className: 'text-[#7dd3fc]' });
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex), className: 'text-slate-300' });
  }
  return tokens;
}

function tokenizeMarkdownLine(line: string): CodeToken[] {
  if (/^\s*#{1,6}\s/.test(line)) {
    return [{ text: line, className: 'text-[#7dd3fc] font-semibold' }];
  }
  if (/^\s*```/.test(line)) {
    return [{ text: line, className: 'text-[#c084fc]' }];
  }
  if (/^\s*[-*]\s/.test(line)) {
    return [{ text: line, className: 'text-slate-200' }];
  }
  return [{ text: line, className: 'text-slate-300' }];
}

function tokenizeScriptLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const regex = /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[A-Z][A-Za-z0-9.]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b|[{}()[\]])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index), className: 'text-slate-300' });
    }
    const text = match[0];
    if (text.startsWith('//') || text.startsWith('/*')) {
      tokens.push({ text, className: 'text-slate-500 italic' });
    } else if (text.startsWith('"') || text.startsWith("'") || text.startsWith('`')) {
      tokens.push({ text, className: 'text-[#e8a87c]' });
    } else if (text.startsWith('<')) {
      tokens.push({ text, className: 'text-[#38bdf8]' });
    } else if (/^\d/.test(text)) {
      tokens.push({ text, className: 'text-[#86efac]' });
    } else if (KEYWORD_SET.has(text)) {
      tokens.push({ text, className: 'text-[#c084fc]' });
    } else if ('{}()[]'.includes(text)) {
      tokens.push({ text, className: 'text-[#eab308]' });
    } else if (/^[A-Z]/.test(text)) {
      tokens.push({ text, className: 'text-[#7dd3fc]' });
    } else {
      tokens.push({ text, className: 'text-slate-200' });
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex), className: 'text-slate-300' });
  }
  return tokens;
}

export function renderHighlightedLine(line: string, ext: string): React.ReactNode {
  const tokens = tokenizeCodeLine(line, ext);
  return tokens.map((tok, i) => (
    <span key={i} className={tok.className}>
      {tok.text}
    </span>
  ));
}
