import { GraphQLError, Kind, type ASTVisitor, type FieldNode, type SelectionSetNode, type ValidationContext } from 'graphql';

export const MAX_PAGE = 100;
export const LIMITS = { depth: 8, aliases: 10, cost: 10_000 } as const;
/** Listas sem paginacao (entregas de uma mensagem, historico): tamanho tipico usado no calculo. */
const NESTED_LISTS: Readonly<Record<string, number>> = { deliveries: 5, history: 5, subscriptions: 5 };

type Usage = { depth: number; aliases: number; cost: number };

/** Multiplicador do campo. `first` por variavel e desconhecido aqui, entao vale o maximo. */
function sizeOf(field: FieldNode): number {
  const first = field.arguments?.find((a) => a.name.value === 'first')?.value;
  if (first) return first.kind === Kind.INT ? Math.min(Math.max(Number(first.value), 1), MAX_PAGE) : MAX_PAGE;
  return NESTED_LISTS[field.name.value] ?? 1;
}

/** Recusa a consulta antes de executar: profundidade, aliases e custo estimado (campos x tamanho das listas). */
export function limitsRule(context: ValidationContext): ASTVisitor {
  // A regra roda junto com a que recusa fragmento ciclico, entao precisa se proteger sozinha.
  const measure = (set: SelectionSetNode | undefined, multiplier: number, fragments: readonly string[]): Usage => {
    const total: Usage = { depth: 0, aliases: 0, cost: 0 };
    for (const node of set?.selections ?? []) {
      let usage: Usage;
      if (node.kind === Kind.FIELD) {
        if (node.name.value.startsWith('__')) continue; // introspeccao tem chave propria (desligada em producao)
        const inner = measure(node.selectionSet, multiplier * sizeOf(node), fragments);
        usage = { depth: inner.depth + 1, aliases: inner.aliases + (node.alias ? 1 : 0), cost: inner.cost + multiplier };
      } else if (node.kind === Kind.INLINE_FRAGMENT) {
        usage = measure(node.selectionSet, multiplier, fragments);
      } else {
        const name = node.name.value;
        if (fragments.includes(name)) continue;
        usage = measure(context.getFragment(name)?.selectionSet, multiplier, [...fragments, name]);
      }
      total.depth = Math.max(total.depth, usage.depth);
      total.aliases += usage.aliases;
      total.cost += usage.cost;
      if (total.cost > LIMITS.cost) return total; // fragmentos aninhados crescem exponencialmente: para de contar
    }
    return total;
  };
  return {
    OperationDefinition(node) {
      const usage = measure(node.selectionSet, 1, []);
      for (const key of ['depth', 'aliases', 'cost'] as const) {
        if (usage[key] > LIMITS[key]) {
          const what = { depth: 'profundidade', aliases: 'numero de aliases', cost: 'custo estimado' }[key];
          context.reportError(new GraphQLError(`Consulta recusada: ${what} acima de ${LIMITS[key]}`, { nodes: node, extensions: { code: 'CONSULTA_COMPLEXA' } }));
        }
      }
    },
  };
}
