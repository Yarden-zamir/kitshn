// The Worker of kitshn.com: it serves the files of site/ (its static assets) as they are. A cfApp is custom Worker JS,
// so the site has this one line of it.
export default {
  fetch: (request: Request, env: { ASSETS: { fetch(request: Request): Promise<Response> } }) =>
    env.ASSETS.fetch(request),
};
