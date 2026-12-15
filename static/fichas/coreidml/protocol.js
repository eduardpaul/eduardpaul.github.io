// Messages between the page (worker.ts, IdmlWorker) and the Web Worker that runs the engine (worker-thread.ts).
/** The document methods the page may call by name; the others have operations of their own. */
export const documentMethods = [
    'info',
    'readPart',
    'readText',
    'writePart',
    'save',
    'summary',
    'story',
    'xmlStructure',
    'exportXml',
    'validate',
    'apply',
    'fill',
    'replaceText',
    'setRunText',
    'relink',
    'importXml',
];
