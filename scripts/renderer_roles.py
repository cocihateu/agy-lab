"""Keep the desktop Orchestrator picker and the config used to send in agreement."""

import re
from pathlib import Path


IDENT = r"[\w$]+"
# The protobuf namespace is minified differently per release (G in 2.37.0, H in 2.38.0).
UNSPECIFIED = rf"{IDENT}\.Model\.UNSPECIFIED"
ORCH_KEY = rf'(?:"orchestratorModel"|{IDENT}\.ORCHESTRATOR_MODEL)'
EXEC_KEY = rf'(?:"orchestratorExecutorModel"|{IDENT}\.ORCHESTRATOR_EXECUTOR_MODEL)'
ROLE_FILTER = (
    r'var d=new Set\(b==="orchestrator"\?c\.orchestrators:c\.executors\);'
    r'(return a\.filter\(f=>[^;{}]+?f\.modelId!==void 0)'
    rf'&&d\.has\(f\.modelId\.replace\({IDENT},""\)\)'
)

ROLE_MESSAGE = (
    "Orchestrator cannot use the selected models yet. Wait for settings to load, "
    "or reselect the planner and executor in this conversation or in Orchestrator Settings."
)


def replace_one(source, pattern, replacement, description, flags=0):
    patched, count = re.subn(pattern, replacement, source, flags=flags)
    if count != 1:
        raise RuntimeError(f"Unsupported runtime: expected one {description}, found {count}")
    return patched


def patch_picks(source):
    picks = re.findall(rf'(?<![\w$])({IDENT})={IDENT}\.orchestratorModelPicked\b', source)
    if len(picks) != 1:
        raise RuntimeError(f"Unsupported runtime: expected one Orchestrator pick action, found {len(picks)}")
    helpers = (
        Path(__file__).with_name("model_labels.js").read_text(encoding="utf-8")
        + "\n"
        + Path(__file__).with_name("orchestrator_picks.js").read_text(encoding="utf-8")
    )
    # The host has finished selecting the app variant, but no window can send yet.
    source = replace_one(
        source,
        rf'(?<![\w$]){IDENT}\.features\.storageService&&!{IDENT}&&\((?P<store>{IDENT})\.dispatch\(',
        lambda m: (
            'if(window.nativeStorage){try{await agyLabRestorePicks('
            f'{m["store"]},{picks[0]},window.nativeStorage)'
            '}catch(error){agyLabPicksRestored=false;console.error("[AGY Lab] Could not restore Orchestrator models",error)}}'
            + m[0]
        ),
        "desktop storage startup",
    )
    return replace_one(
        source, r'(?<![\w$])function (?=[\w$]+\(a,b=!0,c\)\{var d=[\w$]+\(a,c\)\?\.modelId,'
        rf'f=[\w$]+\(\)\.settings\?\.isVisible\({ORCH_KEY}\))',
        lambda m: helpers + '\nlet agyLabPicksRestored=true;\n'
        + f'const agyLabRoleMessage="{ROLE_MESSAGE}";\n'
        + 'function agyLabCheckedConfig(config){if(config===null)throw Error(agyLabRoleMessage);return config}\n'
        + m[0],
        "Orchestrator request hook",
    )


def patch_effort_labels(source):
    # The server names the top thinking level "Extra High"; every menu row, role
    # summary and the composer tooltip read that text through this one formatter.
    if "groupsByKey" not in source:
        return source
    return replace_one(
        source,
        rf'(?<![\w$])function (?P<fn>{IDENT})\((?P<a>{IDENT}),(?P<b>{IDENT}),(?P<c>{IDENT})\)\{{'
        rf'if\((?P=b)=(?P<wm>{IDENT})\.get\((?P=b)\)\)'
        rf'if\((?P=c)=\((?P=c)=(?P<lookup>{IDENT})\((?P=b),(?P=c)\)\)\?'
        rf'(?P=b)\.groupsByKey\.get\((?P=c)\.groupKey\)\?\.labels\.get\((?P=a)\):void 0\)return (?P<ret>(?:{IDENT}\((?P=c)\)\?\?)?(?P=c));'
        rf'return(?P<tail>\(Object\.hasOwn\({IDENT},(?P=a)\)\?{IDENT}\[(?P=a)\]:void 0\)\?\?(?P=a)| {IDENT}\((?P=a)\)\?\?(?P=a))\}}',
        lambda m: (
            f'function {m["fn"]}({m["a"]},{m["b"]},{m["c"]}){{'
            f'if({m["b"]}={m["wm"]}.get({m["b"]}))'
            f'if({m["c"]}=({m["c"]}={m["lookup"]}({m["b"]},{m["c"]}))?'
            f'{m["b"]}.groupsByKey.get({m["c"]}.groupKey)?.labels.get({m["a"]}):void 0)'
            f'return agyLabNormalizeTooltipEffort({m["ret"]});'
            f'return agyLabNormalizeTooltipEffort({m["tail"].strip()})}}'
        ),
        "thinking effort label formatter",
    )


def patch_role_provider(source):
    pref_match = re.search(rf'(?<![\w$])({IDENT})\(({ORCH_KEY}),b\)\?\?{UNSPECIFIED},h=', source)
    if not pref_match:
        raise RuntimeError("Unsupported runtime: missing Orchestrator settings hook")
    pref, plan_key = pref_match.groups()
    exec_key = ('"orchestratorExecutorModel"' if plan_key == '"orchestratorModel"'
                else plan_key.replace('.ORCHESTRATOR_MODEL', '.ORCHESTRATOR_EXECUTOR_MODEL'))

    source = replace_one(
        source,
        rf'(?<![\w$])(?P<exec>{IDENT})=\(0,(?P<react>{IDENT})\.useMemo\)\(\(\)=>(?P<gate>{IDENT})\?{IDENT}'
        rf'\((?P<props>{IDENT})\.modelOptions,"executor",(?P<roles>{IDENT})\):{IDENT},\[[^\]]+\]\),'
        rf'(?P<show>{IDENT})=(?P<modePrefix>!{IDENT}&&)?(?P<plan>{IDENT})\.length>0,'
        rf'(?P<defPlan>{IDENT})=\(0,(?P=react)\.useMemo\)\(\(\)=>(?P<pickDef>{IDENT})'
        rf'\((?P=plan),"orchestrator",(?P=roles)\),\[(?P=plan),(?P=roles)\]\),'
        rf'(?P<planIdx>{IDENT})=\(0,(?P=react)\.useMemo\)\(\(\)=>(?P=plan)\.length>0\?'
        rf'(?P<buildIdx>{IDENT})\((?P=plan),(?P<grouped>{IDENT})\):(?P<emptyMap>{IDENT}),'
        rf'\[(?P=plan),(?P=grouped)\]\)',
        lambda m: (
            m[0].replace(
                f'{m["show"]}={m["modePrefix"] or ""}{m["plan"]}.length>0,',
                f'agyLabPlanPref={pref}({plan_key},{m["gate"]}),'
                f'agyLabExecPref={pref}({exec_key},{m["gate"]}),'
                f'agyLabShowRoles={m["plan"]}.length>0||Boolean({m["gate"]}&&'
                f'({m["props"]}.orchestratorPick?.model||agyLabPlanPref||agyLabExecPref)),'
                f'{m["show"]}={m["modePrefix"] or ""}agyLabShowRoles,',
            )
            + f',agyLabDefExec=(0,{m["react"]}.useMemo)(()=>{m["pickDef"]}({m["exec"]},"executor",{m["roles"]}),[{m["exec"]},{m["roles"]}])'
            + f',agyLabExecIdx=(0,{m["react"]}.useMemo)(()=>{m["exec"]}.length>0?{m["buildIdx"]}({m["exec"]},{m["grouped"]}):{m["emptyMap"]},[{m["exec"]},{m["grouped"]}])'
            + f',agyLabPlanConflicts=(0,{m["react"]}.useMemo)(()=>agyLabBuildConflicts({m["plan"]}.map(agyItem=>agyItem.label)),[{m["plan"]}])'
            + f',agyLabExecConflicts=(0,{m["react"]}.useMemo)(()=>agyLabBuildConflicts({m["exec"]}.map(agyItem=>agyItem.label)),[{m["exec"]}])'
        ),
        "Orchestrator provider executor memos",
    )
    ctx_match = re.search(
        rf'(?<![\w$])orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),(?=(?:hasModelIcons:{IDENT},)?bestOfNConfig:|orchestratorPick:{IDENT}\.orchestratorPick,hasModelIcons:)',
        source,
    )
    if not ctx_match:
        raise RuntimeError("Unsupported runtime: missing Orchestrator provider context")
    window = source[max(0, ctx_match.start() - 450):ctx_match.start()]
    groups_matches = list(re.finditer(rf'(?<![\w$])groups:({IDENT}),', window))
    if not groups_matches:
        raise RuntimeError("Unsupported runtime: missing Orchestrator provider groups")
    groups_var = groups_matches[-1].group(1)
    source = replace_one(
        source,
        rf'(?<![\w$])orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),(?=(?:hasModelIcons:{IDENT},)?bestOfNConfig:|orchestratorPick:{IDENT}\.orchestratorPick,hasModelIcons:)',
        rf'orchestratorDefaultPlanner:\g<defPlan>,agyLabMenuConflicts:agyLabGroupConflicts({groups_var}),agyLabPlanConflicts,agyLabExecConflicts,agyLabShowRoles,orchestratorDefaultExecutor:agyLabDefExec,orchestratorExecutorIndex:agyLabExecIdx,',
        "Orchestrator provider executor context",
    )
    # 2.42 memoizes the ModelSelectorProvider context value; keep injected values in its dependency list.
    memo_deps = (
        rf'(orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),agyLabMenuConflicts:agyLabGroupConflicts\([^)]+\),'
        rf'agyLabPlanConflicts,agyLabExecConflicts,agyLabShowRoles,'
        rf'orchestratorDefaultExecutor:agyLabDefExec,orchestratorExecutorIndex:agyLabExecIdx,'
        rf'[^}}]+?\}}\),\[[^\]]+?,(?P=defPlan))(?=,)'
    )
    if re.search(memo_deps, source):
        source = replace_one(
            source,
            memo_deps,
            r'\1,agyLabPlanConflicts,agyLabExecConflicts,agyLabShowRoles,agyLabDefExec,agyLabExecIdx',
            "Orchestrator provider executor context dependencies",
        )
    return source


def patch_mendel_bootstrap(source):
    # On cold startup the renderer can fetch Mendel flags before the language server finishes its
    # initial cloud state refresh (which populates enable-orchestrator-model-selection). Without a
    # short retry on an empty flag map, the UI waits for the 5-minute poll interval (3e5 ms).
    pattern = (
        rf'(?<![\w$])async function (?P<fetch>{IDENT})\((?P<a>{IDENT})\)\{{'
        rf'(?P<head>var {IDENT}=[^;]+?;try\{{[^;]+?;if\([^{{}}]+?\)\{{[^{{}}]+?\.stateProvider\.setState\({IDENT}\)\}})'
        rf'(?P<tail>\}}finally\{{[^}}]+?\}}\}})'
        rf'function (?P<start>{IDENT})\((?P<pa>{IDENT})\)\{{(?P<stop>{IDENT})\((?P=pa)\);'
        rf'(?P=pa)\.pollTimer=setInterval\(\(\)=>\{{\s*(?P=fetch)\((?P=pa)\)\s*\}},3E5\)\}}'
    )
    match = re.search(pattern, source)
    if not match:
        return source
    stop_fn = match["stop"]
    stop_pattern = (
        rf'function {re.escape(stop_fn)}\((?P<a>{IDENT})\)\{{'
        rf'(?P=a)\.pollTimer!==null&&\(clearInterval\((?P=a)\.pollTimer\),(?P=a)\.pollTimer=null\)\}}'
    )
    if not re.search(stop_pattern, source):
        return source

    def inject_retry(m):
        a = m["a"]
        fetch = m["fetch"]
        retry_code = (
            f'if({a}.agyLabRetryTimer){{clearTimeout({a}.agyLabRetryTimer);{a}.agyLabRetryTimer=null}}'
            f'if(Object.keys({a}.experiments).length===0||({a}.isFlagsPending?.()??!1)){{'
            f'const agyNow=Date.now();'
            f'if(agyNow-({a}.agyLabLastEmptyAt||0)>6e4){a}.agyLabEmptyRetries=0;'
            f'{a}.agyLabLastEmptyAt=agyNow;'
            f'const agyN=({a}.agyLabEmptyRetries??0)+1;'
            f'if(agyN<=8&&{a}.pollTimer!==null){{'
            f'{a}.agyLabEmptyRetries=agyN;'
            f'{a}.agyLabRetryTimer=setTimeout(()=>{{{a}.agyLabRetryTimer=null;{fetch}({a})}},Math.min(1e3*2**(agyN-1),8e3))'
            f'}}}}else {a}.agyLabEmptyRetries=0;'
        )
        return (
            f'async function {fetch}({a}){{'
            f'{m["head"]};{retry_code}{m["tail"]}'
            f'function {m["start"]}({m["pa"]}){{{m["stop"]}({m["pa"]});'
            f'{m["pa"]}.pollTimer=setInterval(()=>{{{fetch}({m["pa"]})}},3E5)}}'
        )

    source = replace_one(source, pattern, inject_retry, "Mendel bootstrap empty-flag retry")
    return replace_one(
        source,
        stop_pattern,
        lambda m: (
            f'function {stop_fn}({m["a"]}){{'
            f'{m["a"]}.pollTimer!==null&&(clearInterval({m["a"]}.pollTimer),{m["a"]}.pollTimer=null);'
            f'{m["a"]}.agyLabRetryTimer&&(clearTimeout({m["a"]}.agyLabRetryTimer),{m["a"]}.agyLabRetryTimer=null)}}'
        ),
        "Mendel bootstrap retry timer cleanup",
    )


def patch_role_state(source):
    return replace_one(
        source,
        rf'(?<![\w$])defaultPlanner:(?P<unspec>{UNSPECIFIED}),isSettingsCustom:!1,isServerDefault:!1,'
        rf'planner:(?P=unspec),setOverride:void 0\}};\s*'
        rf'(?P<gate>function (?P<gateFn>{IDENT})\([^)]+\)\{{[^}}]+\}}\s*'
        rf'function {IDENT}\(a,b,c,d,f\)\{{b=(?P=gateFn)\(b\?c:void 0\);'
        rf'var g=(?P<pref>{IDENT})\({ORCH_KEY},b\)\?\?(?P=unspec),'
        rf'h=(?P=pref)\({EXEC_KEY},b)&&f&&d\.length>0(?P<tail>\)\?\?(?P=unspec);'
        rf'if\(!b\|\|!c\)return {IDENT};)'
        rf'b=(?P<eligible>{IDENT})\(g,a\);d=f\?(?P=eligible)\(h,d\):(?P=unspec);'
        rf'd=b!==(?P=unspec)\|\|d!==(?P=unspec);'
        rf'h=f&&c\.model==="default";a=c\.model==="default"\?(?P=unspec):(?P=eligible)\(c\.model,a\);'
        rf'f=f&&\(h\|\|a===(?P=unspec)&&!d\);'
        rf'return\{{defaultPlanner:b,isSettingsCustom:d,isServerDefault:f,'
        rf'planner:f\?(?P=unspec):a!==(?P=unspec)\?\s*a:b,setOverride:c\.select\}}\}}',
        lambda m: (
            f'defaultPlanner:{m["unspec"]},defaultExecutor:{m["unspec"]},'
            f'isSettingsCustom:!1,isServerDefault:!1,planner:{m["unspec"]},executor:{m["unspec"]},setOverride:void 0}};'
            f'{m["gate"]}{m["tail"]}'
            'const agyPick=agyLabParsePick(c.model);'
            f'const agySetP={m["eligible"]}(g,a),agySetE={m["eligible"]}(h,d);'
            f'const agySetCustom=agySetP!=={m["unspec"]}||(f&&agySetE!=={m["unspec"]});'
            f'const agyWantP=agyPick.isDefault?{m["unspec"]}:(agyPick.planner||g);'
            f'const agyWantE=agyPick.isDefault?{m["unspec"]}:(agyPick.executor||h);'
            f'const agyValidP=agyWantP?{m["eligible"]}(agyWantP,a):{m["unspec"]};'
            f'const agyValidE=agyWantE?{m["eligible"]}(agyWantE,d):{m["unspec"]};'
            f'const agySrvDef=f&&(agyPick.isDefault||(!agyWantP&&!agyWantE));'
            f'return{{defaultPlanner:agySetP,defaultExecutor:agySetE,isSettingsCustom:agySetCustom,'
            f'isServerDefault:agySrvDef,'
            f'planner:agySrvDef?{m["unspec"]}:agyWantP&&!agyValidP?-1:agyValidP,'
            f'executor:agySrvDef?{m["unspec"]}:agyWantE&&!agyValidE?-1:agyValidE,'
            'setOverride:c.select}}'
        ),
        "Orchestrator UI role state hook",
    )


def patch_picker_menu(source):
    def inject_roles(m):
        # The 2.35 picker has no telemetry or display options. Reuse each host's own
        # component signature and run its hooks before branching to the two role menus.
        head = m["head"]
        track = re.search(rf'var ({IDENT})={IDENT}=>\{{if\(', head) if m["veKey"] else None
        if m["veKey"] and not track:
            raise RuntimeError("Unsupported runtime: missing Orchestrator pick tracking")
        return (
            f'{m["signature"]},agyLabRoles}})=>{{{head}'
            f'if(agyLabRoles)return agyLabRenderRoleMenu({{React:{m["react"]},Sub:{m["sub"]},'
            f'Trigger:{m["trig"]},Popup:{m["pop"]},Item:{m["item"]},Sep:{m["sep"]},Picker:{m["slc"]},'
            f'closeMenu:{m["close"]},track:{track[1] if track else "undefined"},rows:{m["rows"]},index:{m["idx"]},'
            f'selected:{m["sel"]},defaultModelOption:{m["defOpt"] or "undefined"},onPick:{m["onPick"]},'
            f'defaultOption:{m["defChoice"]},collisionBoundary:{m["bound"]},'
            f'hideThinkingEffort:{m["hide"] or "false"},veKey:{m["veKey"] or "undefined"},roles:agyLabRoles}});'
            f'const agyRowConflicts=agyLabRowsConflicts({m["rows"]});'
            f'{m["ret"]}'
        )

    return replace_one(
        source,
        rf'(?<![\w$])(?P<signature>var (?P<slc>{IDENT})=\(\{{rows:(?P<rows>{IDENT}),index:(?P<idx>{IDENT}),'
        rf'selected:(?P<sel>{IDENT}),(?:defaultModelOption:(?P<defOpt>{IDENT}),)?onPick:(?P<onPick>{IDENT}),'
        rf'defaultOption:(?P<defChoice>{IDENT}),submenuCollisionBoundary:(?P<bound>{IDENT})'
        rf'(?:,hideThinkingEffort:(?P<hide>{IDENT})=!1,veKey:(?P<veKey>{IDENT}))?)\}}\)=>\{{'
        rf'(?P<head>var (?P<close>{IDENT})={IDENT}\(\).{{0,1000}}?)'
        rf'(?P<ret>return (?P<react>{IDENT})\.createElement\((?P=react)\.Fragment,null,(?P=defChoice)&&'
        rf'(?P=react)\.createElement\((?P=react)\.Fragment,null,'
        rf'(?P=react)\.createElement\((?P<item>{IDENT}),\{{"data-testid":"orchestrator-picker-default",.{{0,1200}}?'
        rf'(?P=rows)\.length>0&&(?P=react)\.createElement\((?P<sep>{IDENT}),null\)\),{IDENT}\.map\(.{{0,2800}}?'
        rf'return (?P=react)\.createElement\((?P<sub>{IDENT}),\s*\{{key:[^}}]+,title:[^}}]+\}},'
        rf'(?P=react)\.createElement\((?P<trig>{IDENT}),\s*\{{selected:[^,]+,"data-testid":"orchestrator-picker-row",'
        rf'"data-model-base":[^,]+,.{{0,1200}}?\),(?P=react)\.createElement\((?P<pop>{IDENT}),\s*'
        rf'\{{side:"right",\s*align:"start",collisionBoundary:(?P=bound),className:"min-w-40"\}})',
        inject_roles,
        "Orchestrator dual-role picker menu",
        flags=re.S,
    )


def role_menu_condition(match, expected=1):
    original = f'{match["plan"]}.length>0'
    if match["mid"].count(original) != expected:
        raise RuntimeError("Unsupported runtime: missing role menu visibility condition")
    return match["mid"].replace(original, 'agyLabShowRoles')


def patch_trigger_button(source):
    def replace_trigger(m):
        react_match = re.search(rf'\(0,({IDENT})\.useMemo\)', m["between"])
        if not react_match:
            raise RuntimeError("Unsupported runtime: missing Orchestrator trigger React hook")
        react = react_match[1]
        plan, cur_plan, def_plan = m["plan"], m["curPlan"], m["defPlan"]
        exec_var, plan_idx, fmt = m["exec"], m["planIdx"], m["fmt"]
        label, pair, tip, is_def = m["label"], m["pair"], m["tip"], m["isDef"]
        # The composer button has a fixed height: show shortened names without the
        # reasoning suffix, and keep full names (with Xhigh) for the two-line tooltip.
        short_plan = f'agyLabFormatOption({plan},{cur_plan},{def_plan},{fmt},{plan_idx},!0)'
        short_exec = f'agyLabFormatOption({exec_var},agyLabExec,agyLabDefExec,{fmt},agyLabExecIdx,!0)'
        full_plan = f'agyLabFormatOption({plan},{cur_plan},{def_plan},{fmt},{plan_idx},!1)'
        full_exec = f'agyLabFormatOption({exec_var},agyLabExec,agyLabDefExec,{fmt},agyLabExecIdx,!1)'
        trigger = (
            '((()=>{'
            f'if({is_def}){{{label}="Orchestrator";{pair}="Default (Gemini Pro)";return;}}'
            f'const agyPlanShort={short_plan},agyExecShort={short_exec},'
            f'agyCompact=agyLabCompactTriggerLabel(agyPlanShort,agyExecShort),'
            f'agyPlanFull={full_plan},agyExecFull={full_exec};'
            f'{label}=agyCompact||"Orchestrator";{pair}="";'
            f'{tip}=agyLabOrchestratorTooltip({react},agyPlanFull,agyExecFull);'
            '})())'
        )
        if m.re.groupindex.get("setting") and m["setting"]:
            s = m["setting"]
            return (
                f'orchestratorPlanners:{plan},'
                f'orchestratorExecutors:{exec_var},orchestratorPlannerIndex:{plan_idx},'
                f'orchestratorDefaultPlanner:{def_plan},orchestratorExecutorIndex:agyLabExecIdx,'
                f'orchestratorDefaultExecutor:agyLabDefExec,orchestratorPick:{m["pick"]},'
                f'agyLabShowRoles,contextWindow:{role_menu_condition(m, expected=2)}'
                f'{s}={m["hook"]};'
                f'var {is_def}={s}.isServerDefault,{cur_plan}={s}.planner,agyLabExec={s}.executor,'
                f'{m["between"]}'
                f'{trigger}'
                f'{m["after"]},{plan},{cur_plan},{def_plan},{exec_var},agyLabExecIdx,agyLabDefExec,agyLabExec'
            )
        return (
            f'orchestratorPlanners:{plan},'
            f'orchestratorExecutors:{exec_var},orchestratorPlannerIndex:{plan_idx},'
            f'orchestratorDefaultPlanner:{def_plan},orchestratorExecutorIndex:agyLabExecIdx,'
            f'orchestratorDefaultExecutor:agyLabDefExec,orchestratorPick:{m["pick"]},'
            f'agyLabShowRoles,contextWindow:{role_menu_condition(m)}'
            f'{{isServerDefault:{is_def},planner:{cur_plan},executor:agyLabExec}}'
            f'{m["between"]}'
            f'{trigger}'
            f'{m["after"]},{exec_var},agyLabExecIdx,agyLabDefExec,agyLabExec'
        )

    legacy = (
        rf'(?<![\w$])orchestratorPlanners:(?P<plan>{IDENT}),'
        rf'orchestratorExecutors:(?P<exec>{IDENT}),orchestratorPlannerIndex:(?P<planIdx>{IDENT}),'
        rf'orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),orchestratorPick:(?P<pick>{IDENT}),'
        rf'contextWindow:(?P<mid>{IDENT}(?:,[^{{}};]{{0,250}})?\}}={IDENT}\(\),[^;]{{0,450}}?)'
        rf'\{{isServerDefault:(?P<isDef>{IDENT}),planner:(?P<curPlan>{IDENT})\}}'
        rf'(?P<between>={IDENT}\((?P=plan),.{{0,2200}}?)'
        rf'\((?P<label>{IDENT})="Orchestrator",\s*(?P<pair>{IDENT})=\s*(?P=isDef)\?"Default \(Gemini Pro\)":'
        rf'\((?P=pair)=(?P=plan)\.find\({IDENT}=>{IDENT}\.value===(?P=curPlan)\)\?\?(?P=defPlan)\)\?'
        rf'(?P<fmt>{IDENT})\((?P=pair),(?P=planIdx)(?:,(?P<hide>{IDENT}))?\):""\)'
        rf'(?P<after>:.{{0,400}}?return\{{label:(?P=label),tooltipContent:(?P<tip>{IDENT}),[^}}]+\}}\}},\[[^\]]+)(?=\]\))'
    )
    if re.search(legacy, source, re.S):
        return replace_one(source, legacy, replace_trigger, "Orchestrator trigger button label", flags=re.S)
    # 2.42 reads nvd() fields via a local object and precomputes the active planner row outside useMemo.
    modern = (
        rf'(?<![\w$])orchestratorPlanners:(?P<plan>{IDENT}),'
        rf'orchestratorExecutors:(?P<exec>{IDENT}),orchestratorPlannerIndex:(?P<planIdx>{IDENT}),'
        rf'orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),orchestratorPick:(?P<pick>{IDENT}),'
        rf'contextWindow:(?P<mid>{IDENT}(?:,[^{{}};]{{0,250}})?\}}={IDENT}\(\),[^;]{{0,450}}?;\s*(?:[^;]{{0,120}};){{0,2}})'
        rf'(?P<setting>{IDENT})=(?P<hook>{IDENT}\((?P=plan),[^;]+?\));'
        rf'var (?P<isDef>{IDENT})=(?P=setting)\.isServerDefault,(?P<curPlan>{IDENT})=(?P=setting)\.planner,'
        rf'(?P<between>.{{0,3000}}?)'
        rf'\((?P<label>{IDENT})="Orchestrator",\s*(?P<pair>{IDENT})=\s*(?P=isDef)\?"Default \(Gemini Pro\)":'
        rf'{IDENT}\?(?P<fmt>{IDENT})\({IDENT},(?P=planIdx)(?:,(?P<hide>{IDENT}))?\):""\)'
        rf'(?P<after>:.{{0,400}}?return\{{label:(?P=label),tooltipContent:(?P<tip>{IDENT}),[^}}]+\}}\}},\[[^\]]+)(?=\]\))'
    )
    return replace_one(source, modern, replace_trigger, "Orchestrator trigger button label", flags=re.S)

def _build_orchestrator_row_replacement(m, exec_var, pick_var):
    original = m[0]
    row_label = m["rowLabel"]
    fallback = m["localized"] or m["fallback"]
    is_def = m["isDef"]
    plan = m["plan"]
    cur_plan = m["curPlan"]
    def_plan_opt = m["defPlanOpt"]
    plan_opt = m["planOpt"]
    fmt = m["fmt"]
    plan_idx = m["planIdx"]
    hide = m["hide"] or "false"
    on_def = m["onDef"]
    set_ov = m["setOv"]
    select_model = m["selectModel"]
    kept = m["kept"]
    active = m["active"]
    opt = m["opt"]
    plan_opt_marker = f'{plan_opt}={is_def}?void 0:'
    plan_opt_start = original.index(plan_opt_marker) if plan_opt_marker in original else original.index(f'{row_label}=')
    setup = original[:plan_opt_start]
    marker = '"data-testid":"model-selector-orchestrator-model",'
    if marker not in m["jsx"]:
        raise RuntimeError("Unsupported runtime: missing Orchestrator model label element")
    jsx = m["jsx"].replace(marker, marker + 'title:agyRowTitle,', 1)
    return (
        f'{setup}'
        f'{plan_opt}={is_def}||{cur_plan}<0?void 0:{plan}.find(agyItem=>agyItem.value==={cur_plan})??{def_plan_opt};'
        f'let agyDefExecOpt={exec_var}.find(agyItem=>agyItem.value===agyLabDefExec)??agyLabDefExecOpt,'
        f'agyExecOpt={is_def}||agyLabExec<0?void 0:{exec_var}.find(agyItem=>agyItem.value===agyLabExec)??agyDefExecOpt,'
        f'agyPlanFull={cur_plan}<0?"Unavailable":{plan_opt}?agyLabNormalizeTooltipEffort({fmt}({plan_opt},{plan_idx},{hide})):"",'
        f'agyExecFull=agyLabExec<0?"Unavailable":agyExecOpt?agyLabNormalizeTooltipEffort({fmt}(agyExecOpt,agyLabExecIdx,{hide})):"",'
        f'agyPlanText={cur_plan}<0?"Unavailable":agyLabShortFormatted({plan_opt},agyPlanFull,agyLabPlanConflicts),'
        f'agyExecText=agyLabExec<0?"Unavailable":agyLabShortFormatted(agyExecOpt,agyExecFull,agyLabExecConflicts),'
        f'agyFullRow={is_def}?"":(agyLabExec<0?agyLabOrchestratorLabel(agyPlanFull,agyExecFull):agyPlanFull||agyExecFull);'
        f'{row_label}={is_def}?"Default (Gemini Pro)":'
        '(agyLabExec<0?agyLabOrchestratorLabel(agyPlanText,agyExecText):agyPlanText||agyExecText)'
        f'||{fallback};'
        f'const agyRowTitle=agyLabDiffTitle({row_label},agyFullRow);'
        f'{on_def}=()=>{{{set_ov}("default");{select_model}({kept})}};'
        f'{jsx}min-w-56 max-w-80{m["slcOpen"]}'
        f'onPick:{opt}=>{{{set_ov}(agyLabPickRole({pick_var}?.model,"planner",{opt}.value));{select_model}({kept})}},'
        f'agyLabRoles:{{isDefault:{is_def},plannerSummary:{is_def}?"Default":agyPlanText,'
        f'plannerTitle:{is_def}?void 0:agyLabDiffTitle(agyPlanText,agyPlanFull),'
        f'executorSummary:{is_def}?"Default":agyExecText,'
        f'executorTitle:{is_def}?void 0:agyLabDiffTitle(agyExecText,agyExecFull),'
        f'executor:{exec_var}.length>0||agyLabExec<0?{{rows:agyLabExecRows,index:agyLabExecIdx,'
        f'selected:{active}?agyExecOpt:void 0,defaultModelOption:agyDefExecOpt,'
        f'onPick:{opt}=>{{{set_ov}(agyLabPickRole({pick_var}?.model,"executor",{opt}.value));{select_model}({kept})}}'
        f'}}:void 0}},'
        f'{m["slcTail"]}'
    )


def patch_orchestrator_row(source):
    row_vars = {}

    def replace_state(m):
        row_vars["exec"] = m["exec"]
        row_vars["pick"] = m["pick"]
        row_vars["cur_plan"] = m["curPlan"]
        return (
            f'orchestratorPlanners:{m["plan"]},'
            f'orchestratorExecutors:{m["exec"]},orchestratorPlannerIndex:{m["planIdx"]},'
            f'orchestratorDefaultPlanner:{m["defPlan"]},orchestratorExecutorIndex:agyLabExecIdx,'
            f'orchestratorDefaultExecutor:agyLabDefExecOpt,orchestratorPick:{m["pick"]},'
            f'agyLabMenuConflicts,agyLabPlanConflicts,agyLabExecConflicts,agyLabShowRoles,{role_menu_condition(m)}'
            f'{{defaultPlanner:{m["setPlan"]},defaultExecutor:agyLabDefExec,isSettingsCustom:{m["custom"]},'
            f'isServerDefault:{m["isDef"]},planner:{m["curPlan"]},executor:agyLabExec,setOverride:{m["setOv"]}}}'
            f'{m["hook"]},{m["rows"]}=(0,{m["react"]}.useMemo)(()=>{m["isOrch"]}?{m["buildRows"]}'
            f'({m["plan"]},{m["planIdx"]}):[],[{m["isOrch"]},{m["plan"]},{m["planIdx"]}]),'
            f'agyLabExecRows=(0,{m["react"]}.useMemo)(()=>{m["isOrch"]}?{m["buildRows"]}'
            f'({m["exec"]},agyLabExecIdx):[],[{m["isOrch"]},{m["exec"]},agyLabExecIdx])'
        )

    def replace_state_modern(m):
        row_vars.update(exec=m["exec"], pick=m["pick"], plan=m["plan"], curPlan=m["curPlan"], isDef=m["isDef"])
        s = m["setting"]
        return (
            f'orchestratorPlanners:{m["plan"]},'
            f'orchestratorExecutors:{m["exec"]},orchestratorPlannerIndex:{m["planIdx"]},'
            f'orchestratorDefaultPlanner:{m["defPlan"]},orchestratorExecutorIndex:agyLabExecIdx,'
            f'orchestratorDefaultExecutor:agyLabDefExecOpt,orchestratorPick:{m["pick"]},'
            f'agyLabMenuConflicts,agyLabPlanConflicts,agyLabExecConflicts,agyLabShowRoles,{role_menu_condition(m)}'
            f'{s}={m["hook"]},'
            f'{m["setPlan"]}={s}.defaultPlanner,agyLabDefExec={s}.defaultExecutor,'
            f'{m["custom"]}={s}.isSettingsCustom,{m["isDef"]}={s}.isServerDefault,'
            f'{m["curPlan"]}={s}.planner,agyLabExec={s}.executor,{m["setOv"]}={s}.setOverride,'
            f'{m["rows"]}=(0,{m["react"]}.useMemo)(()=>{m["isOrch"]}?{m["buildRows"]}'
            f'({m["plan"]},{m["planIdx"]}):[],[{m["isOrch"]},{m["plan"]},{m["planIdx"]}]),'
            f'agyLabExecRows=(0,{m["react"]}.useMemo)(()=>{m["isOrch"]}?{m["buildRows"]}'
            f'({m["exec"]},agyLabExecIdx):[],[{m["isOrch"]},{m["exec"]},agyLabExecIdx])'
        )

    legacy_state = (
        rf'(?<![\w$])orchestratorPlanners:(?P<plan>{IDENT}),'
        rf'orchestratorExecutors:(?P<exec>{IDENT}),orchestratorPlannerIndex:(?P<planIdx>{IDENT}),'
        rf'orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),orchestratorPick:(?P<pick>{IDENT}),'
        rf'(?P<mid>(?:hasModelIcons:{IDENT},)?contextWindow:{IDENT}(?:,enableVeLogging:{IDENT})?\}}={IDENT}\(\),[^;]{{0,450}}?)'
        rf'\{{defaultPlanner:(?P<setPlan>{IDENT}),isSettingsCustom:(?P<custom>{IDENT}),'
        rf'isServerDefault:(?P<isDef>{IDENT}),planner:(?P<curPlan>{IDENT}),setOverride:(?P<setOv>{IDENT})\}}'
        rf'(?P<hook>={IDENT}\((?P=plan),(?P<isOrch>{IDENT}),(?P=pick),(?P=exec),{IDENT}\)),'
        rf'(?P<rows>{IDENT})=\(0,(?P<react>{IDENT})\.useMemo\)\(\(\)=>(?P=isOrch)\?(?P<buildRows>{IDENT})'
        rf'\((?P=plan),(?P=planIdx)\):\[\],\[(?P=isOrch),(?P=plan),(?P=planIdx)\]\)'
    )
    if re.search(legacy_state, source, re.S):
        source = replace_one(source, legacy_state, replace_state, "Orchestrator menu row state", flags=re.S)
        row_pattern = (
            rf'let (?:{IDENT}={IDENT}\.keptRow,)?(?P<defPlanOpt>{IDENT})=(?P<plan>{IDENT})'
            rf'\.find\({IDENT}=>\s*{IDENT}\.value==={IDENT}\)\?\?(?P<defPlan>{IDENT});'
            rf'(?P<planOpt>{IDENT})=(?P<isDef>{IDENT})\?void 0:(?P=plan)\.find\({IDENT}=>\s*{IDENT}\.value===(?P<curPlan>{IDENT})\)\?\?(?P=defPlanOpt);'
            rf'(?P<rowLabel>{IDENT})=(?:(?P<localized>chrome\.i18n\.getMessage\("\d+"\));(?P=rowLabel)=)?'
            rf'(?P=isDef)\?"Default \(Gemini Pro\)":(?P=planOpt)\?'
            rf'(?P<fmt>{IDENT})\((?P=planOpt),(?P<planIdx>{IDENT})(?:,(?P<hide>{IDENT}))?\):'
            rf'(?P<fallback>(?(localized)(?P=rowLabel)|"The Orchestrator\x27s own planner"));'
            rf'(?P<onDef>{IDENT})=\(\)=>\{{\s*(?P<setOv>{IDENT})\({IDENT}\?"default":{UNSPECIFIED}\);(?P<selectModel>{IDENT})\((?P<kept>{IDENT})\)\}};'
            rf'(?P<jsx>return {IDENT}\.createElement\({IDENT},\{{title:"Orchestrator"\}},.{{0,2200}}?'
            rf'\{{"data-testid":"model-selector-orchestrator-model",.{{0,1200}}?\)\),\s*'
            rf'{IDENT}\.createElement\({IDENT},\{{side:"right",align:"start",className:")min-w-56(?P<slcOpen>"\}},'
            rf'\s*{IDENT}\.createElement\({IDENT},\s*\{{rows:{IDENT},\s*index:(?P=planIdx),selected:(?P<active>{IDENT})\?\s*(?P=planOpt):void 0,'
            rf'defaultOption:(?P<coord>{IDENT})\?\{{selected:(?P=active)&&(?P=isDef),onPick:(?P=onDef)\}}:void 0,'
            rf'(?:defaultModelOption:(?P=defPlanOpt),)?)'
            rf'onPick:(?P<opt>{IDENT})=>\{{(?P=opt)=(?P=opt)\.value;(?P=setOv)\('
            rf'\({IDENT}\?{IDENT}&&(?P=opt)===(?P=defPlanOpt)\?\.value:(?P=opt)===(?P=defPlanOpt)\?\.value\)'
            rf'\?{UNSPECIFIED}:(?P=opt)\);(?P=selectModel)\((?P=kept)\)\}},'
            rf'(?P<slcTail>submenuCollisionBoundary:"viewport"(?:,hideThinkingEffort:(?P=hide),veKey:(?:{IDENT}\?"v211":void 0|"v211"))?)(?=\}}\))'
        )
        return replace_one(
            source, row_pattern,
            lambda m: _build_orchestrator_row_replacement(m, row_vars["exec"], row_vars["pick"]),
            "Orchestrator menu row dual submenu", flags=re.S,
        )
    modern_state = (
        rf'(?<![\w$])orchestratorPlanners:(?P<plan>{IDENT}),'
        rf'orchestratorExecutors:(?P<exec>{IDENT}),orchestratorPlannerIndex:(?P<planIdx>{IDENT}),'
        rf'orchestratorDefaultPlanner:(?P<defPlan>{IDENT}),orchestratorPick:(?P<pick>{IDENT}),'
        rf'(?P<mid>(?:hasModelIcons:{IDENT},)?contextWindow:{IDENT}(?:,enableVeLogging:{IDENT})?\}}={IDENT}\(\),[^;]{{0,450}}?)'
        rf'(?P<setting>{IDENT})=(?P<hook>{IDENT}\((?P=plan),(?P<isOrch>{IDENT}),(?P=pick),(?P=exec),{IDENT}\)),'
        rf'(?P<setPlan>{IDENT})=(?P=setting)\.defaultPlanner,(?P<custom>{IDENT})=(?P=setting)\.isSettingsCustom,'
        rf'(?P<isDef>{IDENT})=(?P=setting)\.isServerDefault,(?P<curPlan>{IDENT})=(?P=setting)\.planner,'
        rf'(?P<setOv>{IDENT})=(?P=setting)\.setOverride,'
        rf'(?P<rows>{IDENT})=\(0,(?P<react>{IDENT})\.useMemo\)\(\(\)=>(?P=isOrch)\?(?P<buildRows>{IDENT})'
        rf'\((?P=plan),(?P=planIdx)\):\[\],\[(?P=isOrch),(?P=plan),(?P=planIdx)\]\)'
    )
    source = replace_one(source, modern_state, replace_state_modern, "Orchestrator menu row state", flags=re.S)
    is_def_v = re.escape(row_vars["isDef"])
    modern_row = (
        rf'let {IDENT}=\s*{IDENT}\.keptRow;\s*'
        rf'(?P<rowLabel>{IDENT})=(?P<localized>chrome\.i18n\.getMessage\("\d+"\));'
        rf'(?P=rowLabel)=(?P<isDef>{is_def_v})\?"Default \(Gemini Pro\)":(?P<planOpt>{IDENT})\?'
        rf'(?P<fmt>{IDENT})\((?P=planOpt),(?P<planIdx>{IDENT})(?:,(?P<hide>{IDENT}))?\):'
        rf'(?P<fallback>(?P=rowLabel));'
        rf'(?P<onDef>{IDENT})=\(\)=>\{{\s*(?P<setOv>{IDENT})\({IDENT}\?"default":{UNSPECIFIED}\);(?P<selectModel>{IDENT})\((?P<kept>{IDENT})\)\}};'
        rf'(?P<jsx>return {IDENT}\.createElement\({IDENT},\{{title:"Orchestrator"\}},.{{0,2200}}?'
        rf'\{{"data-testid":"model-selector-orchestrator-model",.{{0,1200}}?\)\),\s*'
        rf'{IDENT}\.createElement\({IDENT},\{{side:"right",align:"start",className:")min-w-56(?P<slcOpen>"\}},'
        rf'\s*{IDENT}\.createElement\({IDENT},\s*\{{rows:{IDENT},\s*index:(?P=planIdx),selected:(?P<active>{IDENT})\?\s*(?P=planOpt):void 0,'
        rf'defaultOption:(?P<coord>{IDENT})\?\{{selected:(?P=active)&&(?P=isDef),onPick:(?P=onDef)\}}:void 0,'
        rf'defaultModelOption:(?P<defPlanOpt>{IDENT}),)'
        rf'onPick:(?P<opt>{IDENT})=>\{{(?P=opt)=(?P=opt)\.value;(?P=setOv)\('
        rf'\({IDENT}\?{IDENT}&&(?P=opt)===(?P=defPlanOpt)\?\.value:(?P=opt)===(?P=defPlanOpt)\?\.value\)'
        rf'\?{UNSPECIFIED}:(?P=opt)\);(?P=selectModel)\((?P=kept)\)\}},'
        rf'(?P<slcTail>submenuCollisionBoundary:"viewport"(?:,hideThinkingEffort:(?P=hide),veKey:(?:{IDENT}\?"v211":void 0|"v211"))?)(?=\}}\))'
    )

    def replace_modern_row(m):
        # Supply the hoisted plan/curPlan names from replace_state_modern.
        synthetic = {0: m[0], **m.groupdict(), "plan": row_vars["plan"], "curPlan": row_vars["curPlan"]}
        return _build_orchestrator_row_replacement(synthetic, row_vars["exec"], row_vars["pick"])

    return replace_one(source, modern_row, replace_modern_row, "Orchestrator menu row dual submenu", flags=re.S)


def patch_role_resolution(source):
    # A preference of zero is meaningful only after the first userConfig snapshot.
    legacy_provider = r'case "orchestratorModel":return a\.rootProvider\.getState\(\)\.userConfig'
    if re.search(legacy_provider, source):
        source = replace_one(
            source, legacy_provider,
            r'case "agyLabRoleSettingsReady":return a.serverUserConfigReceived;\g<0>',
            "Orchestrator settings provider",
        )
    else:
        source = replace_one(
            source,
            rf'getPrefValue:(?P<key>{IDENT})=>\{{(?=var (?P<entry>{IDENT})={IDENT}\.get\((?P=key)\);'
            rf'(?:if\((?P=entry)\)return {IDENT}\.read\((?P=entry)\);switch\((?P=key)\)\{{'
            rf'|(?P=entry)\?(?P=key)={IDENT}\.read\((?P=entry)\):\((?P=entry)={IDENT}\?\.get\((?P=key)\)))',
            r'\g<0>if(\g<key>==="agyLabRoleSettingsReady")return a.serverUserConfigReceived;',
            "Orchestrator settings provider",
        )
    source = replace_one(
        source, rf'q=(?P<pref>{IDENT})\((?P<execKey>{EXEC_KEY}),m\)\?\?(?P<unspecified>{UNSPECIFIED}),r=',
        r'q=\g<pref>(\g<execKey>,m)??\g<unspecified>,'
        r'agyReady=\g<pref>("agyLabRoleSettingsReady",m),r=', "Orchestrator settings subscription",
    )
    # null means custom roles cannot be sent. undefined remains the host's ordinary
    # single-model / server-managed case. Keep the host's eligibility and mode gates.
    source = replace_one(
        source,
        rf'(?:var|let) (?P<planList>{IDENT})={IDENT}\((?P<catalog>{IDENT}),"orchestrator",(?P<meta>{IDENT})\),'
        rf'(?P<execList>{IDENT})={IDENT}\((?P=catalog),"executor",(?P=meta)\),'
        rf'(?P<defPlan>{IDENT})=(?:[^,;()]|\([^)]*\))+,(?P<defExec>{IDENT})=(?:[^;()]|\([^)]*\))+;'
        rf'if\(n==="default"\)var (?P<target>{IDENT})=\{{planner:(?P<unspec>{UNSPECIFIED}),executor:(?P=unspec),'
        rf'defaultPlanner:(?P<plan>{IDENT}),defaultExecutor:(?P<exec>{IDENT})\}};'
        rf'else (?P=target)=(?P<eligible>{IDENT})\(n,(?P=planList)\),(?P=target)=\{{planner:(?P=target)!==(?P=unspec)'
        rf'\?(?P=target):(?P=eligible)\(p,(?P=planList)\),executor:(?P=eligible)\(q,(?P=execList)\),'
        rf'defaultPlanner:(?P=plan),defaultExecutor:(?P=exec)\}}'
        rf'\}}(?P=target)=(?P<pair>{IDENT})\(d,(?P=target)\)',
        lambda m: (
            m[0][:m[0].index('if(n==="default")')]
            + 'var agyPick=agyLabParsePick(n);'
            + 'if(!agyPick.isDefault){'
            + 'if(!agyReady||(!agyLabPicksRestored&&!n))return null;'
            + 'const agyPlanner=agyPick.planner||p,agyExecutor=agyPick.executor||q;'
            + f'if((agyPlanner&&!{m["eligible"]}(agyPlanner,{m["planList"]}))||(agyExecutor&&!{m["eligible"]}(agyExecutor,{m["execList"]})))return null;'
            + '}'
            + f'if(agyPick.isDefault)var {m["target"]}={{planner:{m["unspec"]},executor:{m["unspec"]},'
            + f'defaultPlanner:{m["plan"]},defaultExecutor:{m["exec"]}}};'
            + f'else{{let agyP={m["eligible"]}(agyPick.planner,{m["planList"]}),agyE={m["eligible"]}(agyPick.executor,{m["execList"]}),'
            + f'agyExec=agyE!=={m["unspec"]}?agyE:{m["eligible"]}(q,{m["execList"]});'
            + f'{m["target"]}={{planner:agyP!=={m["unspec"]}?agyP:{m["eligible"]}(p,{m["planList"]}),'
            + f'executor:agyExec,defaultPlanner:{m["plan"]},defaultExecutor:{m["exec"]}}}}}'
            + f'}}{m["target"]}={m["pair"]}(d,{m["target"]});'
            + f'if(!agyPick.isDefault&&{m["target"]}){{{m["target"]}=agyLabExecutionPair({m["target"]},{m["catalog"]});if({m["target"]}===null)return null;}}'
            + f'if(!agyPick.isDefault&&!{m["target"]}&&(agyPick.planner||agyPick.executor||p||q))return null'
        ),
        "Orchestrator role resolution",
    )
    source = replace_one(
        source,
        rf'(\[m,d,{IDENT},n,p,q,{IDENT})\]\);var (?P<pv>{IDENT})=b\?\.planModel,(?P<ev>{IDENT})=b\?\.executionModel;return\s*'
        rf'(?P<memo>\(0,{IDENT}\.useMemo\)\(\(\)=>[^;]+?,\[(?P=pv),(?P=ev)\]\))\}}',
        r'\1,agyReady]);var \g<pv>=b?.planModel,\g<ev>=b?.executionModel;const agyRoles=\g<memo>;return b===null?null:agyRoles}',
        "Orchestrator resolved pair",
        flags=re.S,
    )
    return patch_request_config(source)


def patch_request_config(source):
    legacy_cfg = rf'(\(\)=>\{{\s*)(if\({IDENT}\)return {IDENT}\({IDENT}\.CascadeConfigSchema,\{{plannerConfig:)'
    if re.search(legacy_cfg, source):
        return replace_one(source, legacy_cfg, r'\1if(l===null)return null;\2', "Orchestrator request config")

    # 2.39+ builds the cached and live config separately; both must preserve the blocked state.
    modern_cfg = (
        rf'(?P<memo>\(0,{IDENT}\.useMemo\)\(\(\)=>\{{\s*)'
        rf'(?P<mbody>\s*if\({IDENT}\)return {IDENT}\([^)]+?,(?P<roles>{IDENT})(?:,{IDENT})?\)\}},\['
        rf'[^\]]+?\]\),(?P<cbVar>{IDENT})=\(0,{IDENT}\.useCallback\)\(\(\)=>\{{\s*)'
        rf'(?P<cbody>\s*if\({IDENT}&&{IDENT}\)\{{[^}}]+?{IDENT}\([^)]+?,(?P=roles)(?:,{IDENT})?\)\}}\}},'
        rf'\[[^\]]+?\]\),{IDENT}={IDENT}\?(?P=roles):void 0;return\(0,{IDENT}\.useMemo\)\(\(\)=>\(\{{config:{IDENT},\s*orchestratorRequest:{IDENT},getLiveConfig:(?P=cbVar)\}}\))'
    )
    return replace_one(
        source, modern_cfg,
        r'\g<memo>if(\g<roles>===null)return null;\g<mbody>if(\g<roles>===null)return null;\g<cbody>',
        "Orchestrator request config", flags=re.S,
    )


def patch_sends(source):
    source = replace_one(
        source, rf'if\(!(?P<cfg>{IDENT})\)throw Error\("No base config available"\)',
        r'agyLabCheckedConfig(\g<cfg>);\g<0>', "composer send",
    )
    artifact_fallback = (rf'\(\)=>(?P<config>{IDENT})\|\|(?P<proto>{IDENT}\({IDENT}\.CascadeConfigSchema,'
                         rf'\{{plannerConfig:{IDENT}\({IDENT}\.CascadePlannerConfigSchema,\{{planModel:{IDENT}\.Model\.PLACEHOLDER_M7)')
    if re.search(r'CascadePlannerConfigSchema,\{planModel:[\w$]+\.Model\.PLACEHOLDER_M7', source):
        source = replace_one(
            source, artifact_fallback,
            lambda m: f'()=>agyLabCheckedConfig({m["config"]})||{m["proto"]}', "artifact feedback send",
        )
    # 2.39+ computes the missing-workspace reason separately from the final disabled reason.
    config_prefix = (rf'(?:\{{config:(?P<config>{IDENT}),orchestratorRequest:{IDENT}\}}|(?<![\w$])(?P<legacy_config>{IDENT}))'
                     rf'={IDENT}\({IDENT},\s*\{{orchestratorModels:{IDENT},'
                     rf'fallbackConversationId:[^}}]+\}}\)')
    legacy_reason = (config_prefix + rf'[^;]{{0,850}}?,\s*{IDENT}='
                     rf'(?=(?:![^;]{{1,210}}?\?void 0:|{IDENT}\?)`The selected )')
    modern_reason = (config_prefix + rf'.{{0,2000}}?,\s*{IDENT}='
                     rf'(?={IDENT}\?(?:{IDENT}|"[^"]+"):\s*[^\n;]{{0,220}}"The models of this machine are still loading\.")')
    # 2.41+ localizes the loading reason before combining it with workspace/branch restrictions.
    localized_reason = (config_prefix + rf'.{{0,2400}}?,\s*(?P<loading>{IDENT})=chrome\.i18n\.getMessage\("\d+"\),'
                        rf'[^;]{{0,640}}?,\s*{IDENT}=(?=(?:{IDENT}\?{IDENT}:)+{IDENT}\?\?{IDENT}'
                        rf'\?\?\({IDENT}\?(?P=loading):void 0\),\{{dismissed:)')
    # 2.42 destructures {config, orchestratorRequest} directly and adds a third admin-disabled guard.
    destructured_reason = (
        rf'\{{config:(?P<config>{IDENT}),orchestratorRequest:{IDENT}\}}='
        rf'{IDENT}\({IDENT},\s*\{{orchestratorModels:{IDENT},fallbackConversationId:[^}}]+\}}\)'
        rf'.{{0,2200}}?,(?P<loading>{IDENT})=chrome\.i18n\.getMessage\("\d+"\),'
        rf'[^;]{{0,600}}?,\s*{IDENT}=(?=(?:{IDENT}\?{IDENT}:){{2,3}}{IDENT}\?\?{IDENT}'
        rf'\?\?\({IDENT}\?(?P=loading):void 0\),\{{dismissed:)'
    )
    pattern = next(
        (candidate for candidate in (legacy_reason, modern_reason, localized_reason, destructured_reason)
         if re.search(candidate, source, re.S)),
        destructured_reason,
    )
    return replace_one(
        source, pattern,
        lambda m: f'{m[0]}{m["config"] or m["legacy_config"]}===null?agyLabRoleMessage:',
        "composer disabled reason", flags=re.S,
    )


def patch_source(source):
    # The host resolves sorted groups by label. Same-label executor companions must
    # stay in the ID catalogue for sends, but never overwrite a regular picker entry.
    source = replace_one(
        source,
        rf'(a\.forEach\(d=>\{{var f={IDENT}\(d\);f&&)(c\.set\(d\.label,f\)\}}\);return b\.map\()',
        r'\1!agyLabIsExecutorCompanion(f)&&\2', "model sort label index",
    )
    # Preserve upstream role restrictions for official models. Only local variants
    # supplied by the explicit companion may extend both native roles, while
    # hidden executor companion slots stay out of the visible role menus.
    source = replace_one(
        source,
        ROLE_FILTER,
        lambda m: (
            m[0].split("return ", 1)[0]
            + m[1]
            + "&&((d.has(f.modelId.replace("
            + re.search(r"replace\(([^,]+),", m[0])[1]
            + ',""))||f.modelId.startsWith("agy-ext-"))&&!agyLabIsExecutorCompanion(f))'
        ),
        "Orchestrator role filter",
    )
    source = patch_picks(source)
    source = patch_mendel_bootstrap(source)
    source = patch_effort_labels(source)
    source = patch_role_provider(source)
    source = patch_role_state(source)
    source = patch_picker_menu(source)
    source = patch_trigger_button(source)
    source = patch_orchestrator_row(source)
    source = patch_role_resolution(source)
    return patch_sends(source)
