import { expect, test } from 'vitest';
import { buildUiHierarchySnapshot } from '../ui-hierarchy-builder.ts';
import { parseUiHierarchyXml } from './ui-hierarchy-fixtures.ts';

function presentedLabels(content: string, interactiveOnly = false): (string | undefined)[] {
  const tree = parseUiHierarchyXml(`<hierarchy>${content}</hierarchy>`);
  return buildUiHierarchySnapshot(tree, undefined, { interactiveOnly })
    .nodes.map((node) => node.label)
    .filter((label) => label !== undefined);
}

test('a web panel moved off screen keeps its on-screen descendants', () => {
  const page = `<node class="android.webkit.WebView" text="Dashboard" bounds="[0,0][400,800]" visible-to-user="true">
    <node class="android.view.View" text="Off-screen panel" bounds="[-400,0][0,800]" visible-to-user="false">
      <node class="android.widget.Button" text="Off-screen action" bounds="[-380,20][-200,80]" clickable="true" visible-to-user="false" />
      <node class="android.view.View" bounds="[-400,0][0,800]" visible-to-user="false">
        <node class="android.widget.Button" text="On-screen action" bounds="[20,20][380,80]" clickable="true" visible-to-user="true" />
      </node>
    </node>
  </node>`;

  expect(presentedLabels(page)).toEqual(['Dashboard', 'On-screen action']);
  expect(presentedLabels(page, true)).toContain('On-screen action');
});

test('an invisible web subtree stays hidden when no descendant is reported visible with an area', () => {
  expect(
    presentedLabels(`<node class="android.webkit.WebView" text="Dashboard" bounds="[0,0][400,800]" visible-to-user="true">
      <node class="android.view.View" text="Hidden panel" bounds="[0,0][400,800]" visible-to-user="false">
        <node class="android.widget.Button" text="Hidden action" bounds="[20,20][180,80]" clickable="true" visible-to-user="false" />
        <node class="android.widget.Button" text="Unreported action" bounds="[20,100][180,160]" clickable="true" />
        <node class="android.widget.Button" text="Empty action" bounds="[20,200][20,200]" clickable="true" visible-to-user="true" />
      </node>
    </node>`),
  ).toEqual(['Dashboard']);
});

test('an invisible WebView hides its page', () => {
  expect(
    presentedLabels(`<node class="android.widget.FrameLayout" bounds="[0,0][400,800]" visible-to-user="true">
      <node class="android.webkit.WebView" text="Background page" bounds="[0,0][400,800]" visible-to-user="false">
        <node class="android.widget.Button" text="Background action" bounds="[20,20][180,80]" clickable="true" visible-to-user="true" />
      </node>
      <node class="android.widget.TextView" text="Shown" bounds="[0,300][400,360]" visible-to-user="true" />
    </node>`),
  ).toEqual(['Shown']);
});
