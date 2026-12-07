import {Component, h} from '@stencil/core'

/** Never finishes loading, so every render containing it runs into the hydrate timeout. */
@Component({tag: 'fixture-hang', shadow: false})
export class FixtureHang {
  componentWillLoad() {
    return new Promise(() => undefined)
  }

  render() {
    return <div>never</div>
  }
}
