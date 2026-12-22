/**
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */
import {
  fireEvent,
  render,
  screen,
  userEvent,
  within,
} from 'spec/helpers/testing-library';
import AnnotationLayerControl, { mapStateToProps } from './index';

type State = Parameters<typeof mapStateToProps>[0];

const buildState = (user: unknown): State =>
  ({
    charts: {},
    explore: {
      controls: {
        viz_type: { value: 'line' },
        color_scheme: { value: 'supersetColors' },
      },
    },
    user,
  }) as unknown as State;

test('grants canReadAnnotation when a role holds can_read on Annotation', () => {
  const state = buildState({
    roles: { Gamma: [['can_read', 'Annotation']] },
  });
  expect(mapStateToProps(state).canReadAnnotation).toBe(true);
});

test('denies canReadAnnotation when no role holds the permission', () => {
  const state = buildState({
    roles: { Gamma: [['can_read', 'Chart']] },
  });
  expect(mapStateToProps(state).canReadAnnotation).toBe(false);
});

test('denies canReadAnnotation when the user has no roles', () => {
  expect(mapStateToProps(buildState({})).canReadAnnotation).toBe(false);
  expect(mapStateToProps(buildState(undefined)).canReadAnnotation).toBe(false);
});

test('opens the edit and add annotation popovers from the keyboard', async () => {
  const state = buildState({});
  render(
    <AnnotationLayerControl
      name="annotation_layers"
      validationErrors={[]}
      actions={{ setControlValue: jest.fn() }}
      onChange={jest.fn()}
      value={[
        {
          key: 'release-marker',
          name: 'Release marker',
          show: true,
          annotation: '',
          timeout: new Date(0),
          formData: null,
        },
      ]}
    />,
    {
      useRedux: true,
      reducers: {
        charts: () => state.charts,
        explore: () => state.explore,
        user: () => state.user,
      },
    },
  );

  const list = screen.getByRole('list');
  const rows = within(list).getAllByRole('listitem');
  expect(list.tagName).toBe('UL');
  expect(rows.map(row => row.parentElement)).toEqual([list, list]);

  const edit = within(rows[0]).getByRole('button', { name: 'Release marker' });
  userEvent.tab();
  expect(edit).toHaveFocus();
  userEvent.type(edit, '{enter}', { skipClick: true });
  expect(await screen.findByText('Edit annotation layer')).toBeInTheDocument();
  expect(edit).toHaveAttribute('aria-expanded', 'true');

  fireEvent.keyDown(edit, { key: 'Escape' });
  expect(edit).toHaveAttribute('aria-expanded', 'false');

  const add = within(rows[1]).getByRole('button', {
    name: 'Add annotation layer',
  });
  userEvent.tab();
  expect(add).toHaveFocus();
  userEvent.type(add, '{space}', { skipClick: true });
  expect(add).toHaveAttribute('aria-expanded', 'true');
  expect(
    await screen.findByText('Add annotation layer', { selector: 'div' }),
  ).toBeInTheDocument();
});
