import {buildUrl} from 'url-vir';

const githubRepoUrl = 'https://github.com/electrovir/agent-storm';

export const siteUrls = {
    home: import.meta.env.BASE_URL,
    docs: `${import.meta.env.BASE_URL}docs/`,
    github: githubRepoUrl,
    readme: buildUrl(githubRepoUrl, {
        hash: 'readme',
    }).href,
    latestRelease: buildUrl(githubRepoUrl, {
        paths: [
            'releases',
            'latest',
        ],
    }).href,
};

/**
 * Resolves a file from `www-static` against the site's base path, which is a subfolder on GitHub
 * Pages.
 */
export function getStaticFileUrl(fileName: string) {
    return `${import.meta.env.BASE_URL}${fileName}`;
}

export function getPackageDocsUrl(dirName: string) {
    return `${siteUrls.docs}${dirName}/`;
}

export function getNpmPackageUrl(packageName: string) {
    return buildUrl('https://www.npmjs.com', {
        paths: [
            'package',
            packageName,
        ],
    }).href;
}
