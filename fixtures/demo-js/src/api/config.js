export const DEFAULT_TIMEOUT_MS = 5000;

export const endpoints = {
  users: "/api/users",
  posts: "/api/posts",
};

for (const env of ["dev", "staging", "prod"]) {
  endpoints[`${env}-base`] = `https://${env}.example.com`;
}

export default {
  timeoutMs: DEFAULT_TIMEOUT_MS,
  endpoints,
};
