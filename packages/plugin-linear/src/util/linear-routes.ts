import {check} from '@augment-vir/assert';
import {LinearListKind, type LinearWorkspace} from '../linear-api.js';

/** An issue list the Linear tab can show. */
export type LinearListSource = Readonly<{
    kind: LinearListKind;
    /** The view's, team's, or project's id. Empty for `MyIssues`. */
    id: string;
}>;

/** The Linear tab's first route segment while it shows the inbox. */
export const inboxSegment = 'inbox';

/** The Linear tab's first route segment for `source`, such as `view_<id>` or `my-issues`. */
export function toListSegment({kind, id}: LinearListSource) {
    return id ? `${kind}_${id}` : kind;
}

/** The list a first route segment names. Undefined for the inbox, or a segment that names none. */
export function parseListSegment(segment: string | undefined): LinearListSource | undefined {
    const [
        kind = '',
        ...idParts
    ] = (segment || '').split('_');
    return check.isEnumValue(kind, LinearListKind)
        ? {
              kind,
              id: idParts.join('_'),
          }
        : undefined;
}

/** The list's name, as the sidebar shows it. Undefined while the workspace hasn't loaded. */
export function findListName({
    source,
    workspace,
}: Readonly<{
    source: LinearListSource;
    workspace: Readonly<LinearWorkspace> | undefined;
}>) {
    const listNames: Record<LinearListKind, () => string | undefined> = {
        [LinearListKind.View]() {
            return workspace?.views.find((view) => view.id === source.id)?.name;
        },
        [LinearListKind.Team]() {
            return workspace?.teams.find((team) => team.id === source.id)?.name;
        },
        [LinearListKind.Project]() {
            return workspace?.teams
                .flatMap((team) => team.projects)
                .find((project) => project.id === source.id)?.name;
        },
        [LinearListKind.MyIssues]() {
            return 'My issues';
        },
    };
    return listNames[source.kind]();
}
