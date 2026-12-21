export type BilingualMatch = {start: number; end: number; text: string};
export type BilingualSearch = {
  hints: string[];
  score(text: string): number;
  matches(text: string, limit?: number): BilingualMatch[];
  hits(text: string): {group:number; at:number; weight:number}[];
};
export function prepareBilingualSearch(query: string): BilingualSearch;
export function bilingualHints(query: string): string[];
