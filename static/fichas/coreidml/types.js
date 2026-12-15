// Shapes of the JSON the library takes and returns (include/coreidml.h), the same as in @coreidml/node. Options are
// sent as they are written here (camelCase, the names the library reads). Results name the fields callers rely on
// and keep an index signature, so fields a later library adds stay reachable. In WebAssembly every path is a path
// in the engine's in-memory file system: fonts, placed images and the images of a PDF import are files there (see
// CoreIdml.addFonts, addLinks and writeFile).
export {};
