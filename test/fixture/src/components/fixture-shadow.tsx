import {Component, Prop, h} from '@stencil/core'

/** Shadow DOM with a slot: serialized as declarative shadow DOM. */
@Component({tag: 'fixture-shadow', styles: ':host{display:block}.inner{color:red}', shadow: true})
export class FixtureShadow {
  @Prop() heading: string = 'Shadow'

  render() {
    return (
      <section class="inner">
        <h2>{this.heading}</h2>
        <slot></slot>
      </section>
    )
  }
}
