/** A published workspace package whose TypeDoc output the site hosts under `docs/<dirName>/`. */
export type DocPackage = {
    /** The npm package name. */
    name: string;
    description: string;
    /** The package's folder under `packages/`, which is also its folder under `docs/`. */
    dirName: string;
};

/** Filled in by the landing package's Vite config, which reads every non-private package. */
declare const VITE_DOC_PACKAGES: ReadonlyArray<Readonly<DocPackage>>;

export function getDocPackages() {
    return VITE_DOC_PACKAGES;
}
