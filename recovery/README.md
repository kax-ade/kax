# Cadre NSH prototype (archive only)

These 26 files predate the Kax implementation. Continue development on
feat/nsh-client, not here. To reproduce the original tree, start in the root
of this archive branch with a fresh sibling path:

The base is an ancestor of this branch. Use a full clone or run
`git fetch --unshallow origin` in a shallow clone.

```sh
git worktree add --detach ../prototype 08552eb342cd109f448c6b39ad4c560518d497c0 &&
git -C ../prototype apply --index "$PWD/recovery/prototype.patch" &&
git -C ../prototype write-tree
```

Expected tree: `3127b51a5baddced40bd733a03cf0033869882a6`.
