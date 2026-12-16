/** Maps each item's `id` to the first item with that id, so a repeated id keeps its first item. */
export function indexFirstById<const Item extends Readonly<{id: string}>>(
    items: ReadonlyArray<Item>,
) {
    return items.reduce((itemsById, item) => {
        return itemsById.has(item.id) ? itemsById : itemsById.set(item.id, item);
    }, new Map<string, Item>());
}
