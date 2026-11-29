/**
 * `@jordond/kit/zod`: the zod that kit parses `kit.config.ts` with. Code in `.kit/` imports it from
 * here, so a command's schemas and kit's own are one copy of zod and the repo pins none.
 */
export * from 'zod'
export { default } from 'zod'
