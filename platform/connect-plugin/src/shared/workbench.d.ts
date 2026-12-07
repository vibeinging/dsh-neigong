// Generated from the Agent workbench model by connect-plugin/build.mjs.
export interface WorkbenchAction {
    label: string;
    /** 发给 AI 的话；表单提交到表（table）时可以不填 */
    prompt: string;
    /** 表单提交到应用自带的表：直接插入一行，不经过 AI；表格的行按钮写表时是表格自己的那张表 */
    table?: string;
    /** 行按钮：直接改这一行的这几个字段（不经过 AI） */
    set?: Record<string, unknown>;
    /** 行按钮：删掉这一行（点两次确认） */
    delete?: boolean;
}
/** 组件在宽面板上占多宽；窄面板上一律占满一行（指标两个一行）。 */
export type WidgetWidth = 'full' | 'wide' | 'half' | 'third' | 'quarter';
export interface WorkbenchField {
    name: string;
    label: string;
    kind: 'text' | 'number' | 'date' | 'select';
    required?: boolean;
    options?: string[];
}
export interface WorkbenchColumn {
    field: string;
    title: string;
    format?: string;
}
export interface WorkbenchWidget {
    type: 'metric' | 'table' | 'chart' | 'checklist' | 'form' | 'actions' | 'markdown' | 'heading' | 'board';
    title?: string;
    width?: WidgetWidth;
    /** 是否默认钉到员工工作台首页（服务端校验最多 2 个只读数据源组件） */
    home?: boolean;
    text?: string;
    /** table：应用自带的表；目录里已经由服务端换成 app__rows 调用 */
    source?: {
        connection: string;
        tool: string;
        args?: Record<string, unknown>;
        table?: string;
    };
    field?: string;
    format?: string;
    /** metric：相比上期的变化比例（0.12 显示为 ↑12%） */
    delta_field?: string;
    rows?: string;
    columns?: WorkbenchColumn[];
    row_actions?: WorkbenchAction[];
    /** table：点开一行看到的详情卡字段 */
    detail?: WorkbenchColumn[];
    /** chart：折线、柱状或饼图；x 是横轴（饼图的分类），y 是数值序列 */
    chart?: 'line' | 'bar' | 'pie';
    x?: string;
    y?: WorkbenchColumn[];
    /** checklist：配置好的条目，或从数据源取（item_field、id_field） */
    items?: {
        id: string;
        text: string;
    }[];
    item_field?: string;
    id_field?: string;
    /** 取到空数据时的一句说明和一个建议操作 */
    empty?: {
        text: string;
        action?: WorkbenchAction;
    };
    fields?: WorkbenchField[];
    submit?: WorkbenchAction;
    actions?: WorkbenchAction[];
}
export interface WorkbenchPane {
    id: string;
    type: 'panel' | 'web';
    title: string;
    url?: string;
    widgets?: WorkbenchWidget[];
}
export interface AppWorkbench {
    panes: WorkbenchPane[];
}
/** 工作台标签页的资源地址前缀：刷新后靠地址还原是哪个应用的哪个窗格（导航参数不会保存）。 */
export declare const workbenchScheme = "dsh-resource://ent-workbench/";
export declare function workbenchAddress(app: string, pane: string): string;
export declare function parseWorkbenchAddress(address: string): {
    app: string;
    pane: string;
} | undefined;
/** 点号路径取值（a.b.0.c）；路径为空返回值本身，取不到返回 undefined。 */
export declare function getPath(value: any, path?: string): any;
export declare function formatValue(value: any, format?: string): string;
/** 1.2 万、3.4 亿：大数字在窄面板上也放得下。 */
export declare function compactNumber(n: number): string;
/** 变化比例 → 「↑12%」「↓3.5%」「持平」；不是数字时返回空字符串。 */
export declare function formatDelta(value: any): {
    text: string;
    direction: 'up' | 'down' | 'flat';
} | undefined;
/** 图表的数据：横轴标签与每个序列的数值（取不到或不是数字的当 0）；最多 60 个点。 */
export declare function chartSeries(result: any, widget: Pick<WorkbenchWidget, 'rows' | 'x' | 'y'>): {
    labels: string[];
    series: {
        title: string;
        format?: string;
        values: number[];
    }[];
};
/** 清单的条目：配置里写好的，或从数据源结果里取（id 取不到时用文字本身）。最多 50 条。 */
export declare function checklistItems(widget: Pick<WorkbenchWidget, 'items' | 'rows' | 'item_field' | 'id_field'>, result?: any): {
    id: string;
    text: string;
}[];
/** 清单状态的键：窗格 id + 组件序号。 */
export declare const checklistKey: (pane: string, widget: number) => string;
/** 把 {{row.x}} / {{form.x}} 换成这一行或这张表单里的值，得到发给 AI 的一段普通文字。 */
export declare function fillPrompt(prompt: string, data: {
    row?: any;
    form?: Record<string, any>;
}): string;
/** 表单提交前的检查；返回第一条错误，没有错误返回空字符串。 */
export declare function checkForm(fields: WorkbenchField[], values: Record<string, any>): string;
/** 表格的行：rows 路径指向的数组；默认最多显示 50 行。 */
export declare function tableRows(result: any, rows?: string, limit?: number): {
    rows: any[];
    total: number;
};
/** 企业工具结果：优先 structuredContent，其次把文字当 JSON 解析，都不行就是文字本身。 */
export declare function toolValue(result: any): any;
export type BoardBlock = {
    type: 'text';
    text: string;
} | {
    type: 'list';
    items: string[];
} | {
    type: 'table';
    columns: string[];
    rows: string[][];
};
export interface Board {
    app: string;
    sessionId: string;
    updatedAt: string;
    blocks: BoardBlock[];
}
/** 校验 AI 写看板的参数；内容只当文字显示，不渲染 HTML。返回规范化后的块或错误。 */
export declare function checkBoardBlocks(blocks: any): {
    blocks?: BoardBlock[];
    error?: string;
};
/** 写表的行按钮：改字段还是删除；不写表的按钮返回 undefined（照常发给 AI）。 */
export declare function rowWriteOf(action: WorkbenchAction): 'set' | 'delete' | undefined;
/** 状态标签的配色：按文字里的关键词分成好 / 进行中 / 坏 / 中性四类。 */
export declare function statusTone(value: unknown): 'good' | 'warn' | 'bad' | 'neutral';
/** 一个组件的数据状态；没有数据源的组件不用。 */
export type WidgetState = {
    status: 'loading';
} | {
    status: 'ready';
    value: any;
} | {
    status: 'forbidden';
} | {
    status: 'error';
    error: string;
};
export interface PanelHandlers {
    /** 正在发送的按钮键；发送返回前同一个按钮不能再点 */
    sending: Set<string>;
    send: (key: string, action: WorkbenchAction, data: {
        row?: any;
        form?: Record<string, any>;
    }) => void;
    refresh: (index: number) => void;
    formValues: (index: number) => Record<string, any>;
    setFormValue: (index: number, name: string, value: any) => void;
    formError: (index: number) => string;
    setFormError: (index: number, error: string) => void;
    /** 清单：勾选了哪些条目、勾选 / 取消 */
    checked?: (index: number) => string[];
    toggleCheck?: (index: number, id: string) => void;
    /** 表格：展开了哪一行的详情卡 */
    expandedRow?: (index: number) => number | string | undefined;
    toggleRow?: (index: number, row: number | string) => void;
    /** 表格：行内实时搜索过滤词 */
    tableFilter?: (index: number) => string;
    setTableFilter?: (index: number, query: string) => void;
    /** 无权限时「去申请」的链接（dsh-neigong 网页上这个连接的页面） */
    requestHref?: (connection: string) => string | undefined;
    /** 网页版：没有 AI，发给 AI 的按钮标成「↗」，点了到 Agent 终端里继续 */
    viaDSH?: boolean;
    /** 删除行的按钮点过一次、等待再点一次确认 */
    armed?: (key: string) => boolean;
}
