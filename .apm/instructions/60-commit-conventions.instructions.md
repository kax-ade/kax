---
description: Conventional Commits, the scope vocabulary, and the co-author prohibition
---
## Commit conventions

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <short summary>

<optional body explaining the why>
```

- **type**: one of `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `build`, `ci`, `perf`, `style`.
- **scope**: the component the change touches, using the names from [DESIGN.md §4 Components](./DESIGN.md): `cadred`, `adapter`, `relay`, `desktop`, `cli`, `protocol`. Use the matching DESIGN.md section name for changes elsewhere (e.g. `transport`, `security`). The scope names the **component, not the language or the directory**: work in `crates/` takes the same scope as the TypeScript it replaces (`feat(cadred): port the shell subsystem`, `fix(protocol): degrade an unknown enum in the generated Rust`). Say in the body which side you touched when the diff does not make it obvious.
- **summary**: imperative mood, lower case, no trailing period, ≤ 72 chars.
- **body**: optional; wrap at 72 chars and explain the *why*, not the *what*. Reference the relevant DESIGN.md section (e.g. `See DESIGN.md §6`) when a commit implements or changes a documented decision.

Do **not** add Claude (or any other AI tool) as a co-author. Never append `Co-Authored-By: Claude` or any `🤖 Generated with` trailer to commit messages.
