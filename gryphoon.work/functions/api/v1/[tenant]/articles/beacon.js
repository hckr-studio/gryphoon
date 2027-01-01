/**
 * @param {EventContext<Env>} context
 */
export async function onRequestPost({ request, env, params }) {
  const form = await request.formData();
  const { url, event } = Object.fromEntries(form);
  const articles = await env.articlesShare.getByName(params.tenant);
  await articles.bumpStats(url, event);
  return new Response(null, { status: 202 });
}
