import {Component, Prop, State, h} from '@stencil/core'

/** Waits like a component that loads data from a backend before it renders. */
@Component({tag: 'fixture-async', shadow: false})
export class FixtureAsync {
  @Prop() delay: number = 50
  @State() loaded = false

  async componentWillLoad() {
    await new Promise(resolve => setTimeout(resolve, this.delay))
    this.loaded = true
  }

  render() {
    return <div class="async">{this.loaded ? 'loaded' : 'loading'}</div>
  }
}
