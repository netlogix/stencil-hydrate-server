import {Component, Prop, h} from '@stencil/core'

/**
 * A fixed amount of synchronous work per render, like a component with expensive render logic.
 * A count of iterations rather than a duration, so CPU throttling slows it down instead of cutting
 * it short.
 */
@Component({tag: 'fixture-heavy', shadow: false})
export class FixtureHeavy {
  @Prop() work: number = 1_000_000

  render() {
    let checksum = 0
    for (let i = 0; i < this.work; i++) {
      checksum = (checksum * 31 + i) % 1_000_003
    }
    return <div class="heavy">checksum {checksum}</div>
  }
}
