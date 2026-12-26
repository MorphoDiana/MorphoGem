// MorphoGem Project-Group Skill Manager UI (§7 & §8.3)
// Zero-Markdown artist form view + TA 1-click approval / hard-constraint binding + .mgmod group export
import {tr, onLocaleChange} from './i18n.mjs';

const ALL_STAGES = [
  ['bom', '智能拆件', 'BOM'],
  ['whole_views', '整机多视图', 'Whole Views'],
  ['part_design', '部件设计', 'Part Design'],
  ['part_views', '部件四视图', 'Part Views'],
  ['clay', 'Blender 白模', 'Clay'],
  ['coloring', '投影上色', 'Coloring'],
  ['material', 'PBR 材质', 'Material'],
  ['tripo_mesh', 'Tripo 柔体', 'Tripo Soft'],
  ['tripo_retexture', 'Tripo 重贴图', 'Tripo Retexture'],
  ['assembly', '整模装配', 'Assembly'],
  ['final', '成品验收', 'Final'],
  ['lowpoly', '低模派生', 'Low-Poly'],
  ['rigging', '角色绑定 · Agent 经验', 'Character rig · Agent guidance'],
  ['motion', '动作编排 · Agent 经验', 'Motion · Agent guidance'],
];

const ASSET_CATEGORIES = [
  ['character', '角色', 'Character'],
  ['weapon', '兵器/法杖', 'Weapon'],
  ['building', '建筑/炮塔', 'Building'],
  ['vehicle', '载具/机甲', 'Vehicle'],
  ['prop', '道具/饰品', 'Prop'],
];

const SURFACE_TYPES = [
  ['organic', '柔体 (Tripo)', 'Organic (Tripo)'],
  ['hard_surface', '硬表面 (Blender)', 'Hard Surface (Blender)'],
];

const TOPOLOGIES = [
  ['quad', '四边面 (Quad)', 'Quad'],
  ['auto', '自动三角/混合', 'Auto'],
];

const VALIDATOR_SPECS = [
  {id: 'maxFaces', zh: '面数上限 (maxFaces)', en: 'Max Faces (maxFaces)', kind: 'int', placeholder: '60000'},
  {id: 'minFaces', zh: '面数下限 (minFaces)', en: 'Min Faces (minFaces)', kind: 'int', placeholder: '1500'},
  {id: 'minQuadRatio', zh: '最低四边面占比 0~1 (minQuadRatio)', en: 'Min Quad Ratio 0~1 (minQuadRatio)', kind: 'ratio', placeholder: '0.8'},
  {id: 'minHeadRatio', zh: '最低头身比 (minHeadRatio)', en: 'Min Head Ratio (minHeadRatio)', kind: 'float', placeholder: '2.5'},
  {id: 'maxHeadRatio', zh: '最高头身比 (maxHeadRatio)', en: 'Max Head Ratio (maxHeadRatio)', kind: 'float', placeholder: '8.5'},
  {id: 'forbiddenStages', zh: '禁用阶段 (forbiddenStages)', en: 'Forbidden Stages (forbiddenStages)', kind: 'stages', placeholder: 'tripo_retexture'},
];

function el(tag, className = '', text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function stageLabel(id) {
  const hit = ALL_STAGES.find(s => s[0] === id);
  return hit ? tr(hit[1], hit[2]) : id;
}

async function callSkillsApi(payload = null, query = '') {
  const res = payload
    ? await fetch('/api/project-skills', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      })
    : await fetch(`/api/project-skills${query ? `?${query}` : ''}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error?.message || data?.error?.code || (typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`));
  }
  return data;
}

export function mountSkillManagerPane(container, hooks = {}) {
  let state = {
    activeGroupId: 'default-studio',
    groups: [],
    builtin: [],
    active: [],
    candidates: [],
    dormant: [],
    modAdapted: [],
    loading: false,
    error: '',
    missingCheck: null,
    editingProposalId: null,
    creatingNew: false,
    creatingGroup: false,
    hardConstraintSkillId: null,
  };

  const countBadge = document.querySelector('#modSkillsCount');

  function updateCountBadge() {
    if (!countBadge) return;
    const total = (state.active?.length || 0) + (state.candidates?.length || 0);
    countBadge.textContent = String(total);
  }

  async function refresh({checkProject = true} = {}) {
    state.loading = true;
    state.error = '';
    try {
      const proj = hooks.getProject?.();
      const q = [];
      // The selected group is scoped to this project. A cached group from a
      // previous project must not determine the inventory shown after a switch.
      if (proj?.id) q.push(`projectId=${encodeURIComponent(proj.id)}`);
      const data = await callSkillsApi(null, q.join('&'));
      state.activeGroupId = data.activeGroupId || state.activeGroupId || 'default-studio';
      state.groups = Array.isArray(data.groups) ? data.groups : [];
      state.builtin = Array.isArray(data.builtin) ? data.builtin : [];
      state.active = Array.isArray(data.active) ? data.active : [];
      state.candidates = Array.isArray(data.candidates) ? data.candidates : [];
      state.dormant = Array.isArray(data.dormant) ? data.dormant : [];
      state.modAdapted = Array.isArray(data.modAdapted) ? data.modAdapted : [];

      if (checkProject && (proj?.projectGroupId || proj?.skillSnapshot?.length)) {
        state.missingCheck = await callSkillsApi({
          action: 'check-project',
          projectGroupId: proj.projectGroupId || '',
          skillSnapshot: Array.isArray(proj.skillSnapshot) ? proj.skillSnapshot : [],
        }).catch(() => null);
      } else {
        state.missingCheck = null;
      }
    } catch (err) {
      state.error = err?.message || String(err);
    } finally {
      state.loading = false;
      updateCountBadge();
      render();
    }
  }

  function renderAppliesChips(appliesWhen) {
    if (!appliesWhen || typeof appliesWhen !== 'object') return null;
    const row = el('div', 'skm-chip-row');
    for (const [fieldKey, dict] of [
      ['surfaceType', SURFACE_TYPES],
      ['topology', TOPOLOGIES],
      ['assetCategory', ASSET_CATEGORIES],
    ]) {
      const vals = Array.isArray(appliesWhen[fieldKey]) ? appliesWhen[fieldKey] : [];
      for (const v of vals) {
        const hit = dict.find(item => item[0] === v);
        row.append(el('span', 'skm-chip cond', hit ? tr(hit[1], hit[2]) : v));
      }
    }
    return row.childElementCount ? row : null;
  }

  function renderConstraintChips(constraints) {
    if (!Array.isArray(constraints) || !constraints.length) return null;
    const row = el('div', 'skm-chip-row');
    for (const c of constraints) {
      const valTxt = Array.isArray(c.values) ? c.values.join(', ') : String(c.value ?? '');
      row.append(el('span', 'skm-chip hard', `🔒 ${c.validator}: ${valTxt}`));
    }
    return row;
  }

  function renderConstraintBuilder(initialConstraints = [], onSubmit, onCancel) {
    const box = el('div', 'skm-form-box');
    box.append(
      el('strong', '', tr('🔒 绑定宿主硬约束检查项（TA 权限 · 不受 Top-K 截断）', '🔒 Bind Host Hard Constraints (TA Role · Never Top-K Truncated)'))
    );
    const byId = new Map((initialConstraints || []).map(c => [c.validator, c]));
    const controls = new Map();

    const grid = el('div', 'skm-validator-grid');
    for (const spec of VALIDATOR_SPECS) {
      const wrap = el('label', 'skm-val-field');
      wrap.append(el('span', '', tr(spec.zh, spec.en)));
      const prev = byId.get(spec.id);
      const inp = el('input', 'ng-input');
      inp.placeholder = spec.placeholder;
      if (prev) {
        inp.value = spec.kind === 'stages' ? (prev.values || []).join(', ') : String(prev.value ?? '');
      }
      wrap.append(inp);
      grid.append(wrap);
      controls.set(spec.id, {spec, inp});
    }
    box.append(grid);

    const actions = el('div', 'skm-card-actions');
    const saveBtn = el('button', 'ng-btn emerald', tr('✓ 批准并锁定硬约束', '✓ Approve Hard Constraint'));
    saveBtn.onclick = () => {
      const built = [];
      for (const {spec, inp} of controls.values()) {
        const raw = inp.value.trim();
        if (!raw) continue;
        if (spec.kind === 'stages') {
          const values = [...new Set(raw.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean))];
          if (values.length) built.push({validator: spec.id, values});
        } else {
          const num = Number(raw);
          if (!Number.isFinite(num)) {
            hooks.toast?.(tr(`约束值无效：${spec.id}`, `Invalid numeric value: ${spec.id}`));
            return;
          }
          built.push({validator: spec.id, value: spec.kind === 'int' ? Math.round(num) : num});
        }
      }
      if (!built.length) {
        hooks.toast?.(tr('硬约束至少需要填写一项检查器', 'Specify at least one hard-constraint validator'));
        return;
      }
      onSubmit(built);
    };
    const cancelBtn = el('button', 'ng-btn', tr('取消', 'Cancel'));
    cancelBtn.onclick = onCancel;
    actions.append(saveBtn, cancelBtn);
    box.append(actions);
    return box;
  }

  function renderCandidateEditor(item = null, onSaved, onCancel) {
    const meta = item?.meta || item || {};
    const form = el('div', 'skm-form-box');
    form.append(
      el('strong', '', item
        ? tr(`✏️ 编辑候选规则：${meta.title || item.proposalId}`, `✏️ Edit Candidate: ${meta.title || item.proposalId}`)
        : tr('✨ 新建项目组经验 / 规范候选（零 Markdown 表单）', '✨ New Group Rule Candidate (Form View)'))
    );

    const titleInp = el('input', 'ng-input');
    titleInp.placeholder = tr('规则标题，例如：二次元披风与长发默认走柔体 Tripo', 'Rule title, e.g. Route capes & hair to Organic Tripo');
    titleInp.value = meta.title || '';

    const summaryInp = el('input', 'ng-input');
    summaryInp.placeholder = tr('一句话人话说明（用于侧边建议卡与摘要索引）', 'One-sentence artist summary');
    summaryInp.value = item?.summary || '';

    const stageSet = new Set(Array.isArray(meta.stage) ? meta.stage : meta.stage ? [meta.stage] : ['bom']);
    const stageChecksWrap = el('div', 'skm-stage-checks');
    for (const [sid, zh, en] of ALL_STAGES) {
      const lbl = el('label', 'skm-chk');
      const chk = el('input');
      chk.type = 'checkbox';
      chk.checked = stageSet.has(sid);
      chk.onchange = () => {
        if (chk.checked) stageSet.add(sid);
        else stageSet.delete(sid);
      };
      lbl.append(chk, el('span', '', tr(zh, en)));
      stageChecksWrap.append(lbl);
    }

    const surfSel = el('select', 'ng-select');
    surfSel.append(new Option(tr('不限表面类别', 'Any surface type'), ''));
    for (const [sid, zh, en] of SURFACE_TYPES) surfSel.append(new Option(tr(zh, en), sid));
    surfSel.value = meta.appliesWhen?.surfaceType?.[0] || '';

    const topoSel = el('select', 'ng-select');
    topoSel.append(new Option(tr('不限拓扑', 'Any topology'), ''));
    for (const [tid, zh, en] of TOPOLOGIES) topoSel.append(new Option(tr(zh, en), tid));
    topoSel.value = meta.appliesWhen?.topology?.[0] || '';

    const catSel = el('select', 'ng-select');
    catSel.append(new Option(tr('不限资产类型', 'Any asset category'), ''));
    for (const [cid, zh, en] of ASSET_CATEGORIES) catSel.append(new Option(tr(zh, en), cid));
    catSel.value = meta.appliesWhen?.assetCategory?.[0] || '';

    const condRow = el('div', 'skm-cond-grid');
    condRow.append(surfSel, topoSel, catSel);

    const bodyArea = el('textarea', 'ng-input');
    bodyArea.rows = 4;
    bodyArea.placeholder = tr(
      '填写通俗工艺要点、正反例对比说明（无需手写 YAML，系统自动封装为标准 SKILL.md）…',
      'Describe practical modeling guidance and positive/negative examples (no YAML required)…'
    );
    bodyArea.value = item?.body || meta.body || '';

    form.append(
      el('div', 'skm-lbl', tr('规则标题 *', 'Rule Title *')),
      titleInp,
      el('div', 'skm-lbl', tr('一句话摘要', 'Short Summary')),
      summaryInp,
      el('div', 'skm-lbl', tr('适用阶段（至少勾选 1 项）', 'Applicable Stages (at least 1)')),
      stageChecksWrap,
      el('div', 'skm-lbl', tr('触发条件（选填）', 'Trigger Conditions (optional)')),
      condRow,
      el('div', 'skm-lbl', tr('工艺经验与正反例说明', 'Guidance & Examples')),
      bodyArea
    );

    const actions = el('div', 'skm-card-actions');
    const saveBtn = el('button', 'ng-btn primary', tr('💾 保存到项目组候选', '💾 Save Candidate'));
    saveBtn.onclick = async () => {
      const title = titleInp.value.trim();
      if (!title) {
        hooks.toast?.(tr('请填写规则标题', 'Enter a rule title'));
        return;
      }
      if (!stageSet.size) {
        hooks.toast?.(tr('请至少勾选一个适用阶段', 'Select at least one stage'));
        return;
      }
      const appliesWhen = {};
      if (surfSel.value) appliesWhen.surfaceType = [surfSel.value];
      if (topoSel.value) appliesWhen.topology = [topoSel.value];
      if (catSel.value) appliesWhen.assetCategory = [catSel.value];
      try {
        if (item?.proposalId) {
          await callSkillsApi({
            action: 'update-candidate',
            proposalId: item.proposalId,
            groupId: state.activeGroupId,
            title,
            summary: summaryInp.value.trim(),
            stage: [...stageSet],
            appliesWhen,
            body: bodyArea.value.trim() || title,
          });
        } else {
          await callSkillsApi({
            action: 'propose',
            groupId: state.activeGroupId,
            scope: 'group',
            title,
            summary: summaryInp.value.trim(),
            stage: [...stageSet],
            kind: 'experience',
            appliesWhen,
            body: bodyArea.value.trim() || title,
          });
        }
        hooks.toast?.(tr('✓ 候选规则已保存', '✓ Candidate saved'));
        await onSaved();
      } catch (err) {
        hooks.toast?.(err?.message || String(err));
      }
    };
    const cancelBtn = el('button', 'ng-btn', tr('取消', 'Cancel'));
    cancelBtn.onclick = onCancel;
    actions.append(saveBtn, cancelBtn);
    form.append(actions);
    return form;
  }

  function renderSkillCard(entry, column) {
    const meta = entry.meta || entry;
    const skillId = meta.skillId || entry.skillId || entry.proposalId || '';
    const kind = meta.kind || entry.kind || 'experience';
    const stages = Array.isArray(meta.stage) ? meta.stage : (meta.stage ? [meta.stage] : []);
    const idx = entry.index || entry.indexEntry || {};
    const card = el('article', `skm-card ${kind === 'hard_constraint' ? 'hard' : ''}`.trim());

    const top = el('div', 'skm-card-head');
    top.append(
      el('strong', 'skm-card-title', meta.title || skillId),
      el(
        'span',
        `skm-badge ${kind === 'hard_constraint' ? 'hard' : 'exp'}`,
        kind === 'hard_constraint' ? tr('🔒 硬约束', '🔒 Hard Constraint') : tr('💡 经验', '💡 Experience')
      )
    );
    if (column === 'candidates' && entry.scope === 'project') {
      top.append(el('span', 'skm-badge proj', tr('当前工程 L3', 'Project L3')));
    }
    card.append(top);

    const stageRow = el('div', 'skm-chip-row');
    for (const st of stages) stageRow.append(el('span', 'skm-chip stage', stageLabel(st)));
    if (Number.isFinite(idx.confidence)) {
      stageRow.append(
        el(
          'span',
          `skm-chip ${idx.confidence < 0.4 ? 'warn' : ''}`.trim(),
          `${tr('置信度', 'Conf.')}: ${Math.round(idx.confidence * 100)}%`
        )
      );
    }
    card.append(stageRow);

    const condChips = renderAppliesChips(meta.appliesWhen);
    if (condChips) card.append(condChips);

    const constraintChips = renderConstraintChips(meta.constraints);
    if (constraintChips) card.append(constraintChips);

    const bodyTxt = String(entry.summary || entry.body || meta.body || '').trim();
    if (bodyTxt) {
      card.append(el('p', 'skm-card-body', bodyTxt.slice(0, 260)));
    }

    if (meta.version) {
      card.append(el('div', 'skm-ver-line', `SHA-256: ${String(meta.version).slice(0, 16)}…`));
    }

    // Advanced raw SKILL.md inspection / edit drawer
    if (entry.rawMarkdown || column === 'active') {
      const rawDetails = el('details', 'skm-raw-details');
      rawDetails.append(el('summary', '', tr('📄 展开标准 SKILL.md（高级 / TA）', '📄 Raw SKILL.md (Advanced / TA)')));
      const rawArea = el('textarea', 'ng-input skm-raw-area');
      rawArea.rows = 6;
      rawArea.value = entry.rawMarkdown || '';
      rawDetails.append(rawArea);
      if (column === 'active' && entry.rawMarkdown) {
        const saveRawBtn = el('button', 'ng-btn', tr('保存 SKILL.md 新版本', 'Save New SKILL.md Version'));
        saveRawBtn.style.marginTop = '6px';
        saveRawBtn.onclick = async () => {
          try {
            await callSkillsApi({
              action: 'approve',
              groupId: state.activeGroupId,
              skillId,
              role: 'ta',
              rawMarkdown: rawArea.value,
            });
            hooks.toast?.(tr('✓ 已保存并生成新内容版本哈希', '✓ Saved with new canonical SHA-256 version'));
            window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
            await refresh();
          } catch (err) {
            hooks.toast?.(err?.message || String(err));
          }
        };
        rawDetails.append(saveRawBtn);
      }
      card.append(rawDetails);
    }

    if (column === 'candidates' && state.editingProposalId === entry.proposalId) {
      card.append(
        renderCandidateEditor(
          entry,
          async () => {
            state.editingProposalId = null;
            await refresh();
          },
          () => {
            state.editingProposalId = null;
            render();
          }
        )
      );
      return card;
    }

    if (state.hardConstraintSkillId === (entry.proposalId || skillId)) {
      card.append(
        renderConstraintBuilder(
          meta.constraints || [],
          async constraints => {
            try {
              await callSkillsApi({
                action: 'approve',
                groupId: state.activeGroupId,
                proposalId: entry.proposalId || undefined,
                skillId: meta.skillId || undefined,
                role: 'ta',
                kind: 'hard_constraint',
                title: meta.title || entry.title,
                stage: stages.length ? stages : ['bom'],
                appliesWhen: meta.appliesWhen || {},
                constraints,
                body: entry.body || meta.body || meta.title || '',
              });
              state.hardConstraintSkillId = null;
              hooks.toast?.(tr('✓ 已由 TA 批准为项目组硬约束', '✓ Approved as group hard constraint'));
              window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
              await refresh();
            } catch (err) {
              hooks.toast?.(err?.message || String(err));
            }
          },
          () => {
            state.hardConstraintSkillId = null;
            render();
          }
        )
      );
      return card;
    }

    const actions = el('div', 'skm-card-actions');
    if (column === 'active') {
      const toHardBtn = el('button', 'ng-btn', tr('🔒 设为硬约束', '🔒 Hard Constraint'));
      toHardBtn.onclick = () => {
        state.hardConstraintSkillId = skillId;
        render();
      };
      const demoteBtn = el('button', 'ng-btn', tr('⏸ 降级休眠', '⏸ Demote Dormant'));
      demoteBtn.onclick = async () => {
        try {
          await callSkillsApi({action: 'demote-dormant', groupId: state.activeGroupId, skillId});
          hooks.toast?.(tr('✓ 已移入休眠区（保留原版本哈希）', '✓ Moved to dormant (version hash preserved)'));
          window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
          await refresh();
        } catch (err) {
          hooks.toast?.(err?.message || String(err));
        }
      };
      actions.append(toHardBtn, demoteBtn);
    } else if (column === 'candidates') {
      if (entry.scope === 'project') {
        const promBtn = el('button', 'ng-btn cyan', tr('📥 收入项目组候选', '📥 Promote to Group'));
        promBtn.onclick = async () => {
          try {
            await callSkillsApi({
              action: 'promote-candidate',
              proposalId: entry.proposalId,
              groupId: state.activeGroupId,
              title: meta.title,
            });
            hooks.toast?.(tr('✓ 已晋升至项目组待审候选区', '✓ Promoted to group candidates'));
            await refresh();
          } catch (err) {
            hooks.toast?.(err?.message || String(err));
          }
        };
        actions.append(promBtn);
      }
      const approveBtn = el('button', 'ng-btn emerald', tr('✓ TA 批准生效', '✓ TA Approve'));
      approveBtn.onclick = async () => {
        try {
          await callSkillsApi({
            action: 'approve',
            groupId: state.activeGroupId,
            proposalId: entry.proposalId,
            role: 'ta',
            kind: kind === 'hard_constraint' ? 'hard_constraint' : 'experience',
          });
          hooks.toast?.(tr('✓ 已批准生效并写入规范版本索引', '✓ Approved & indexed into active skills'));
          window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
          await refresh();
        } catch (err) {
          hooks.toast?.(err?.message || String(err));
        }
      };
      const hardBtn = el('button', 'ng-btn', tr('🔒 设为硬约束', '🔒 Hard Constraint'));
      hardBtn.onclick = () => {
        state.hardConstraintSkillId = entry.proposalId || skillId;
        render();
      };
      const editBtn = el('button', 'ng-btn', tr('✏️ 编辑', '✏️ Edit'));
      editBtn.onclick = () => {
        state.editingProposalId = entry.proposalId;
        render();
      };
      const delBtn = el('button', 'ng-btn danger', tr('忽略', 'Dismiss'));
      delBtn.onclick = async () => {
        try {
          await callSkillsApi({action: 'delete-candidate', proposalId: entry.proposalId, groupId: state.activeGroupId});
          await refresh();
        } catch (err) {
          hooks.toast?.(err?.message || String(err));
        }
      };
      actions.append(approveBtn, hardBtn, editBtn, delBtn);
    } else if (column === 'dormant') {
      const reactBtn = el('button', 'ng-btn emerald', tr('♻️ 重新验证并激活', '♻️ Reactivate'));
      reactBtn.onclick = async () => {
        try {
          await callSkillsApi({action: 'reactivate', groupId: state.activeGroupId, skillId, role: 'ta'});
          hooks.toast?.(tr('✓ 规则已重新激活', '✓ Skill reactivated'));
          window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
          await refresh();
        } catch (err) {
          hooks.toast?.(err?.message || String(err));
        }
      };
      actions.append(reactBtn);
    }
    card.append(actions);
    return card;
  }

  function render() {
    container.replaceChildren();

    // Missing project-group prompt banner when opening a .mgem from another workstation (§7.2)
    if (state.missingCheck && (!state.missingCheck.groupExists || state.missingCheck.missingSkills?.length)) {
      const warnBar = el('div', 'skm-missing-banner');
      const proj = hooks.getProject?.();
      warnBar.append(
        el(
          'span',
          '',
          tr(
            `⚠ 当前工程绑定了项目组「${proj?.projectGroupId || 'unknown'}」（缺 ${state.missingCheck.missingSkills?.length || 0} 条历史快照规则），请导入同事分享的 .mgmod 项目组扩展包以对齐规范。`,
            `⚠ This project references group "${proj?.projectGroupId || 'unknown'}" (${state.missingCheck.missingSkills?.length || 0} snapshot skill(s) missing locally). Import the team .mgmod package to align rules.`
          )
        )
      );
      const impLbl = el('label', 'ng-btn primary', tr('📥 导入项目组 .mgmod', '📥 Import Group .mgmod'));
      impLbl.style.cursor = 'pointer';
      const impIn = el('input');
      impIn.type = 'file';
      impIn.accept = '.mgmod,.zip';
      impIn.hidden = true;
      impIn.onchange = async ev => {
        const f = ev.target.files?.[0];
        ev.target.value = '';
        if (f && hooks.importMgmodFile) {
          await hooks.importMgmodFile(f);
          await refresh();
        }
      };
      impLbl.append(impIn);
      warnBar.append(impLbl);
      container.append(warnBar);
    }

    // Top Group Bar
    const bar = el('div', 'skm-toolbar');
    const left = el('div', 'skm-toolbar-left');
    left.append(el('span', 'skm-lbl-inline', tr('当前项目组：', 'Project Group:')));

    const groupSel = el('select', 'ng-select');
    const groups = state.groups.length
      ? state.groups
      : [{groupId: state.activeGroupId || 'default-studio', name: tr('默认项目组', 'Default Studio Group')}];
    for (const g of groups) {
      groupSel.append(new Option(`${g.name || g.groupId} (${g.groupId})`, g.groupId));
    }
    groupSel.value = state.activeGroupId;
    groupSel.onchange = async () => {
      try {
        const diff = await callSkillsApi({action: 'select-group', groupId: groupSel.value});
        state.activeGroupId = diff.activeGroupId || groupSel.value;
        const proj = hooks.getProject?.();
        if (proj) {
          proj.projectGroupId = state.activeGroupId;
          hooks.onGroupChange?.();
        }
        const diffNote = (diff.added?.length || diff.removed?.length)
          ? tr(`（新增适用 ${diff.added?.length || 0} 条 / 移除 ${diff.removed?.length || 0} 条，仅影响新计划）`, ` (+${diff.added?.length || 0} / -${diff.removed?.length || 0}, applies to new plans only)`)
          : tr('（仅影响新计划）', ' (applies to new plans)');
        hooks.toast?.(`${tr('✓ 已切换项目组', '✓ Switched project group')}${diffNote}`);
        window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
        await refresh();
      } catch (err) {
        hooks.toast?.(err?.message || String(err));
      }
    };

    const newGroupBtn = el('button', 'ng-btn', tr('＋ 新建项目组', '＋ New Group'));
    newGroupBtn.onclick = () => {
      state.creatingGroup = !state.creatingGroup;
      render();
    };
    const newRuleBtn = el('button', 'ng-btn cyan', tr('＋ 新增候选规范', '＋ New Candidate Rule'));
    newRuleBtn.onclick = () => {
      state.creatingNew = !state.creatingNew;
      render();
    };
    left.append(groupSel, newGroupBtn, newRuleBtn);

    const right = el('div', 'skm-toolbar-right');
    const exportGroupBtn = el('button', 'ng-btn emerald', tr('📤 导出项目组扩展包 (.mgmod)', '📤 Export Group Package (.mgmod)'));
    exportGroupBtn.onclick = async () => {
      try {
        const res = await fetch('/api/project-skills', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({action: 'export-mgmod', groupId: state.activeGroupId}),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err?.error?.message || err?.error || `HTTP ${res.status}`);
        }
        const blob = await res.blob();
        const filename = `${state.activeGroupId}-skills.mgmod`;
        hooks.download?.(blob, filename);
        hooks.toast?.(tr(`✓ 已导出项目组扩展包 ${filename}`, `✓ Exported group package ${filename}`));
      } catch (err) {
        hooks.toast?.(err?.message || String(err));
      }
    };
    const reloadBtn = el('button', 'ng-btn', tr('↻ 刷新', '↻ Refresh'));
    reloadBtn.onclick = () => void refresh();
    right.append(exportGroupBtn, reloadBtn);
    bar.append(left, right);
    container.append(bar);

    if (state.creatingGroup) {
      const gBox = el('div', 'skm-form-box');
      const idIn = el('input', 'ng-input');
      idIn.placeholder = tr('项目组代号（小写字母/数字/连字符，如 group-anime-char）', 'Group ID (e.g. group-anime-char)');
      const nameIn = el('input', 'ng-input');
      nameIn.placeholder = tr('项目组显示名称（如：二次元角色组）', 'Display Name (e.g. Anime Character Team)');
      const row = el('div', 'skm-cond-grid');
      const saveG = el('button', 'ng-btn primary', tr('创建并切换', 'Create & Activate'));
      saveG.onclick = async () => {
        const gid = idIn.value.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
        const gname = nameIn.value.trim();
        if (!gid || !gname) {
          hooks.toast?.(tr('请填写项目组代号和名称', 'Enter group ID and display name'));
          return;
        }
        try {
          await callSkillsApi({action: 'save-group', groupId: gid, name: gname, setActive: true});
          state.activeGroupId = gid;
          const proj = hooks.getProject?.();
          if (proj) {
            proj.projectGroupId = gid;
            hooks.onGroupChange?.();
          }
          window.dispatchEvent(new CustomEvent('morphogem-skills-changed'));
          state.creatingGroup = false;
          await refresh();
        } catch (err) {
          hooks.toast?.(err?.message || String(err));
        }
      };
      row.append(idIn, nameIn, saveG);
      gBox.append(row);
      container.append(gBox);
    }

    if (state.creatingNew) {
      container.append(
        renderCandidateEditor(
          null,
          async () => {
            state.creatingNew = false;
            await refresh();
          },
          () => {
            state.creatingNew = false;
            render();
          }
        )
      );
    }

    if (state.error) {
      container.append(el('div', 'skm-error-note', `⚠ ${state.error}`));
    }

    // 3-Column Board: Active / Pending Candidates / Dormant (§8.3)
    const board = el('div', 'skm-three-cols');
    const cols = [
      {
        key: 'active',
        title: tr(`✅ 生效中 (${state.active.length})`, `✅ Active (${state.active.length})`),
        hint: tr('当前项目组已批准的经验与硬约束；审计角色零注入。', 'TA-approved group skills & hard constraints; never injected into blind/stage audits.'),
        items: state.active,
      },
      {
        key: 'candidates',
        title: tr(`🧪 待审核候选 (${state.candidates.length})`, `🧪 Pending Candidates (${state.candidates.length})`),
        hint: tr('来自实战提炼或外部导入，需 TA 批准后才生效。', 'Distilled from builds or imported packages; inactive until TA approval.'),
        items: state.candidates,
      },
      {
        key: 'dormant',
        title: tr(`💤 已休眠 (${state.dormant.length})`, `💤 Dormant (${state.dormant.length})`),
        hint: tr('超过 90 天未验证或实战负反馈降权的旧规则。', 'Unverified >90 days or demoted after repeated negative feedback.'),
        items: state.dormant,
      },
    ];

    for (const col of cols) {
      const colEl = el('section', 'skm-col');
      colEl.append(
        el('div', 'skm-col-head', col.title),
        el('small', 'skm-col-hint', col.hint)
      );
      const list = el('div', 'skm-col-list');
      if (!col.items.length) {
        list.append(el('div', 'skm-empty', tr('暂无条目', 'No entries')));
      } else {
        for (const entry of col.items) {
          list.append(renderSkillCard(entry, col.key));
        }
      }
      colEl.append(list);
      board.append(colEl);
    }
    container.append(board);

    // Built-in L1 & Legacy .mgmod adapted reference footer
    if (state.builtin.length || state.modAdapted.length) {
      const baseDetails = el('details', 'skm-raw-details');
      baseDetails.style.marginTop = '10px';
      baseDetails.append(
        el(
          'summary',
          '',
          tr(
            `📦 查看内置 L1 工艺底座 (${state.builtin.length}) 与已兼容旧 Mod 规则 (${state.modAdapted.length})`,
            `📦 View Built-in L1 Craft Base (${state.builtin.length}) & Adapted Legacy Mod Rules (${state.modAdapted.length})`
          )
        )
      );
      const refList = el('div', 'skm-chip-row');
      refList.style.marginTop = '6px';
      for (const b of state.builtin) {
        const m = b.meta || b;
        refList.append(el('span', 'skm-chip stage', `[L1] ${m.title || m.skillId}`));
      }
      for (const m of state.modAdapted) {
        refList.append(el('span', 'skm-chip cond', `[Mod:${m.modId || 'mod'}] ${m.title || m.skillId}`));
      }
      baseDetails.append(refList);
      container.append(baseDetails);
    }
  }

  onLocaleChange(() => render());
  window.addEventListener('morphogem-skills-changed', () => void refresh());

  return {
    refresh,
    focusProposal: async proposalId => {
      state.editingProposalId = proposalId || null;
      await refresh();
    },
  };
}
