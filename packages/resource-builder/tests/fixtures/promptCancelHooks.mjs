/** Resolve `@inquirer/prompts` to the cancelling stub below. */
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@inquirer/prompts') {
    return {
      url: new URL('./promptCancelPrompts.mjs', import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
