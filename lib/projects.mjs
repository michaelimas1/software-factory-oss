export function configuredProjects(raw = process.env.FACTORY_PROJECTS_JSON) {
  if (!raw) return null;
  const projects = JSON.parse(raw);
  if (!projects || Array.isArray(projects) || typeof projects !== 'object') {
    throw new Error('FACTORY_PROJECTS_JSON must be a project registry object');
  }
  return Object.values(projects).map(({name, type, repo}) => ({name, type, repo}));
}
