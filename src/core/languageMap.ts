const VSCODE_TO_HLJS: Record<string, string> = {
  typescript: 'typescript',
  typescriptreact: 'typescript',
  javascript: 'javascript',
  javascriptreact: 'javascript',
  json: 'json',
  jsonc: 'json',
  jsonl: 'json',
  markdown: 'markdown',
  mdx: 'markdown',
  html: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  'vue-html': 'xml',
  svelte: 'xml',
  astro: 'xml',
  xhtml: 'xml',
  shellscript: 'bash',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  bat: 'dos',
  cmd: 'dos',
  powershell: 'powershell',
  pwsh: 'powershell',
  dockercompose: 'yaml',
  dockerfile: 'dockerfile',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  properties: 'properties',
  dotenv: 'ini',
  python: 'python',
  rust: 'rust',
  go: 'go',
  java: 'java',
  kotlin: 'kotlin',
  swift: 'swift',
  ruby: 'ruby',
  php: 'php',
  c: 'c',
  cpp: 'cpp',
  'objective-c': 'objectivec',
  'objective-cpp': 'objectivecpp',
  csharp: 'csharp',
  fsharp: 'fsharp',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  sql: 'sql',
  graphql: 'graphql',
  lua: 'lua',
  perl: 'perl',
  r: 'r',
  dart: 'dart',
  scala: 'scala',
  elixir: 'elixir',
  erlang: 'erlang',
  haskell: 'haskell',
  clojure: 'clojure',
  makefile: 'makefile',
  cmake: 'cmake',
  diff: 'diff',
  'git-commit': 'diff',
  latex: 'latex',
  tex: 'latex',
  plaintext: 'plaintext',
  log: 'plaintext'
};

const EXT_TO_HLJS: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  bat: 'dos',
  cmd: 'dos',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  env: 'ini',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  scss: 'scss',
  less: 'less',
  sql: 'sql',
  lua: 'lua',
  r: 'r',
  dart: 'dart',
  diff: 'diff',
  patch: 'diff',
  txt: 'plaintext'
};

/**
 * Maps a VS Code document languageId (and optional file path) to a highlight.js language identifier.
 */
export function mapLanguageIdToHljs(languageId: string, filePath?: string): string {
  const normalized = (languageId || '').trim().toLowerCase();

  if (normalized && normalized !== 'plaintext' && VSCODE_TO_HLJS[normalized]) {
    return VSCODE_TO_HLJS[normalized];
  }

  if (filePath) {
    const baseName = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
    if (baseName === 'dockerfile' || baseName.startsWith('dockerfile.')) {
      return 'dockerfile';
    }
    if (baseName === 'makefile' || baseName === 'gnumakefile') {
      return 'makefile';
    }
    const dotIndex = baseName.lastIndexOf('.');
    if (dotIndex !== -1 && dotIndex < baseName.length - 1) {
      const ext = baseName.slice(dotIndex + 1);
      if (EXT_TO_HLJS[ext]) {
        return EXT_TO_HLJS[ext];
      }
    }
  }

  if (normalized) {
    return VSCODE_TO_HLJS[normalized] ?? normalized;
  }

  return 'plaintext';
}
