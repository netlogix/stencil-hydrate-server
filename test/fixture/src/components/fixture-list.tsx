import {Component, Prop, h} from '@stencil/core'

/** CPU bound: renders a long list of nested elements, the bulk of a product listing. */
@Component({tag: 'fixture-list', styleUrl: 'fixture-list.css', shadow: false})
export class FixtureList {
  @Prop() count: number = 200

  render() {
    return (
      <ul class="fixture-list">
        {Array.from({length: this.count}, (_, index) => (
          <li class={{item: true, odd: index % 2 === 1}}>
            <fixture-tile label={`Item ${index}`} price={index * 1.5}></fixture-tile>
          </li>
        ))}
      </ul>
    )
  }
}
