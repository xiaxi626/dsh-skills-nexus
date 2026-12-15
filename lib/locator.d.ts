export interface LocatedSkill {
    skillFile: string;
    resourceBase: string;
}
export interface LocateSkillFilesOptions {
    /**
     * Treat `<dir>/SKILL.md` as the authoritative skill for the whole directory
     * (default `true`). Container layouts — e.g. a platform's project-level
     * `skills/` folder — pass `false` so a root file cannot shadow the bundles
     * discovered one level below it.
     */
    includeRoot?: boolean;
}
export declare function locateSkillFiles(dir: string, options?: LocateSkillFilesOptions): Promise<LocatedSkill[]>;
//# sourceMappingURL=locator.d.ts.map