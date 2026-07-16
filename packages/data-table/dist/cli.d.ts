type DbCommandOptions = {
    argv?: string[];
    cwd?: string;
};
export declare function wipe(options?: DbCommandOptions): Promise<number>;
export declare function migrate(options?: DbCommandOptions): Promise<number>;
export declare function reset(options?: DbCommandOptions): Promise<number>;
export declare function seed(options?: DbCommandOptions): Promise<number>;
export declare function status(options?: DbCommandOptions): Promise<number>;
export {};
//# sourceMappingURL=cli.d.ts.map