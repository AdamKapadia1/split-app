declare module 'fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
}
