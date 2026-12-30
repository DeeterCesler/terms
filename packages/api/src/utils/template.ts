/**
 * Puts each value where its <!--NAME--> marker is. Uses a function as the
 * replacement because in a plain string "$&" and "$'" have a special meaning,
 * and policy summaries can contain dollar signs.
 */
export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/<!--([A-Z_]+)-->/g, (marker, name: string) => values[name] ?? marker);
}
