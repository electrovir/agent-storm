/**
 * Without a certificate, Agent Storm serves only its HTTPS setup over plain http, so that is all a
 * plain http page loads.
 */
if (globalThis.location.protocol === 'https:') {
    await import('./ui/elements/vir-app.element.js');
} else {
    const {VirHttpsSetup} = await import('./ui/elements/vir-https-setup.element.js');
    document.body.replaceChildren(document.createElement(VirHttpsSetup.tagName));
}
