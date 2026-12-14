import {Component, h} from '@stencil/core'

/** Scoped styles: Stencil rewrites selectors and adds scope classes. */
@Component({tag: 'fixture-scoped', styles: '.box{padding:1px}', scoped: true})
export class FixtureScoped {
  render() {
    return (
      <div class="box">
        <slot></slot>
      </div>
    )
  }
}
