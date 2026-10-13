import * as React from "react";
import { useRender } from "@base-ui/react/use-render";

const NODES = ["a", "button", "div", "form", "h2", "h3", "img", "input", "label", "li", "nav", "ol", "p", "select", "span", "svg", "ul"] as const;
type PrimitiveNode = typeof NODES[number];
export type WithRenderPropProps<T extends React.ElementType> = React.ComponentPropsWithoutRef<T> & { render?: React.ReactElement; asChild?: boolean };
export type PrimitiveProps<N extends PrimitiveNode> = WithRenderPropProps<N>;

function createPrimitive<N extends PrimitiveNode>(tag: N) {
  const Component = React.forwardRef<React.ComponentRef<N>, PrimitiveProps<N>>((allProps, ref) => {
    const { asChild, render, children, ...props } = allProps as PrimitiveProps<N> & { children?: React.ReactNode };
    return useRender({ defaultTagName: tag, render: render ?? (asChild ? React.Children.only(children) as React.ReactElement : undefined),
      ref: ref as React.Ref<Element>, props: { ...props, ...(!asChild && children !== undefined ? { children } : {}) },
    });
  });
  Component.displayName = `Primitive.${tag}`;
  return Component;
}
type Primitives = { [N in PrimitiveNode]: React.ForwardRefExoticComponent<React.PropsWithoutRef<PrimitiveProps<N>> & React.RefAttributes<React.ComponentRef<N>>> };
export const Primitive = Object.fromEntries(NODES.map((tag) => [tag, createPrimitive(tag)])) as Primitives;
