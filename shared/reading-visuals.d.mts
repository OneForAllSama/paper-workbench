export function validateDiagram(source:string):string;
export type ChartData={type:'bar'|'line';title:string;unit:string;source:string;page?:number;data:{label:string;value:number;source?:string;page?:number}[]};
export function parseChart(source:string):ChartData;
export const readingVisualInstructions:string;

export function orderIndependentDiagramGroups(source:string, graph:{groups:{id:string;nodes:string[]}[];edges:{start:string;end:string}[];nodeIds:string[]}):string;
